"use strict";
// /challenge is now part of /arena: go there, keeping what the address asked for (?card=, #copy).
location.replace("/arena" + location.search + location.hash);
