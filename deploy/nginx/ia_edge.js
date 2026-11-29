// State-coherent edge cache: the nginx half (njs). See src/edge.ts for the gateway half.
//
// The gateway pushes, into the shared dict `ia_edge` (shared by all nginx workers):
//   i            instance id (database id + gateway boot): absent = not synced
//   g            global epoch (sum of all table epochs)
//   e:<table>    epoch of one app table (bumped in the same transaction as each write)
//   r:<route>    app tables that "GET /path" reads: "a,b" | "" (reads nothing) | "-" (TTL only)
//
// The cache key of a GET is its URL plus the epochs of exactly the app tables its
// path reads. A write to `entries` changes the key of every path that reads
// `entries`, and nothing else: those miss once and are re-read from the gateway;
// all other cached reads keep being served from nginx without touching Node.

function dict() {
  return ngx.shared.ia_edge;
}

// js_set $ia_edge_key: "" when not synced (the request then bypasses the cache).
function key(r) {
  const d = dict();
  const inst = d.get("i");
  if (!inst) return "";
  const route = (r.method === "HEAD" ? "GET" : r.method) + " " + r.uri;
  const deps = d.get("r:" + route);
  if (deps === undefined) return inst + "|g=" + (d.get("g") || "0"); // unknown yet: any write invalidates
  if (deps === "-") return inst + "|ttl";
  let k = inst + "|";
  if (deps !== "") {
    const list = deps.split(",");
    for (let i = 0; i < list.length; i++) k += list[i] + "=" + (d.get("e:" + list[i]) || "0") + ";";
  }
  return k;
}

// js_set $ia_edge_bypass: "1" for paths that have never given a shareable answer
// (private, dynamic, unknown). They skip the cache entirely; otherwise concurrent
// requests for one URL would queue behind proxy_cache_lock (polled every 500 ms)
// only to find the response uncacheable.
function bypass(r) {
  const d = dict();
  if (!d.get("i")) return ""; // not synced: TTL caching as before
  return d.get("r:" + (r.method === "HEAD" ? "GET" : r.method) + " " + r.uri) === undefined ? "1" : "";
}

// js_set $ia_edge_skip: "1" while nginx holds no epochs (just started, gateway down).
function skip(r) {
  return dict().get("i") ? "" : "1";
}

// POST /_ia_edge/sync from the gateway (loopback-only server).
function sync(r) {
  let b;
  try {
    b = JSON.parse(r.requestText || "");
  } catch (e) {
    r.return(400, "bad json");
    return;
  }
  if (!b || typeof b.instance !== "string" || typeof b.epochs !== "object" || typeof b.routes !== "object") {
    r.return(400, "bad payload");
    return;
  }
  const d = dict();
  try {
    // epochs and routes first, the instance last: a reader that sees the new
    // instance also sees every epoch that came with it
    for (const ns in b.epochs) d.set("e:" + ns, String(b.epochs[ns]));
    for (const rt in b.routes) d.set("r:" + rt, String(b.routes[rt]));
    d.set("g", String(b.global || 0));
    d.set("i", b.instance);
  } catch (e) {
    r.return(507, "edge dict full: " + e.message);
    return;
  }
  r.return(200, '{"ok":true}');
}

// GET /_ia_edge/state: what nginx currently holds (for debugging and the dashboard).
function state(r) {
  const d = dict();
  const out = {};
  const keys = d.keys(500);
  for (let i = 0; i < keys.length; i++) out[keys[i]] = d.get(keys[i]);
  r.headersOut["Content-Type"] = "application/json";
  r.return(200, JSON.stringify(out));
}

export default { key, bypass, skip, sync, state };
