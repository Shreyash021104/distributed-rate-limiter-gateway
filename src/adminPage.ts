// The admin console's page, script and styles, served by src/admin.ts at
// /_admin, /_admin/app.js and /_admin/app.css. Kept as strings in the build
// (no static directory to copy, no bundler) and free of any inline script or
// style, so the page can run under a CSP of script-src 'self'.
//
// Every value that came from a client (an IP, a header value, a token
// subject) is written with textContent, never innerHTML.

export const ADMIN_PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Gateway console</title>
<link rel="stylesheet" href="/_admin/app.css">
</head>
<body>
<header>
  <h1>Gateway console</h1>
  <p id="meta" class="muted">Not connected</p>
</header>
<main>
  <p id="error" class="error" hidden></p>

  <section id="login" class="card">
    <h2>Connect</h2>
    <p class="muted">Paste the gateway's <code>ADMIN_TOKEN</code>. It stays in this browser tab only.</p>
    <form id="login-form">
      <input id="token" type="password" autocomplete="off" placeholder="ADMIN_TOKEN" required>
      <button type="submit">Connect</button>
    </form>
  </section>

  <section id="app" hidden>
    <div class="card">
      <div class="row">
        <h2>Routes</h2>
        <button id="logout" class="link" type="button">Disconnect</button>
      </div>
      <div class="scroll">
        <table>
          <thead><tr><th>Path</th><th>Limit</th><th>Algorithm</th><th>Counted by</th><th>Mode</th><th>Tiers</th></tr></thead>
          <tbody id="routes"></tbody>
        </table>
      </div>
    </div>

    <div class="card" id="keys-card" hidden>
      <div class="row">
        <h2>API keys</h2>
        <span id="keys-count" class="muted"></span>
      </div>
      <p class="muted">Issue a key to a customer, move it to another tier, or revoke it. Every replica accepts or rejects it within milliseconds; no config edit or reload.</p>
      <form id="key-form" class="key-form">
        <input id="key-name" placeholder="Name, e.g. acme-production" maxlength="64" required>
        <select id="key-tier" title="Tier: which limits the key gets on each route"></select>
        <select id="key-expiry" title="When the key stops working">
          <option value="">Never expires</option>
          <option value="30">Expires in 30 days</option>
          <option value="90">Expires in 90 days</option>
          <option value="365">Expires in 1 year</option>
        </select>
        <input id="key-note" class="reason" placeholder="Note (optional)" maxlength="200">
        <button type="submit">Issue key</button>
      </form>
      <div id="key-issued" class="issued" hidden>
        <strong>Copy this key now. It will not be shown again.</strong>
        <div class="row"><code id="key-secret"></code><button id="key-copy" type="button">Copy</button></div>
        <p id="key-issued-meta" class="muted"></p>
      </div>
      <div class="scroll">
        <table>
          <thead><tr><th>Name</th><th>Tier</th><th>Created</th><th>Expires</th><th>Note</th><th></th></tr></thead>
          <tbody id="keys"></tbody>
        </table>
      </div>
    </div>

    <div class="card">
      <h2>Temporary overrides</h2>
      <p class="muted">A different limit for one client on one route, or a block, that expires on its own. Set one from a client lookup below. Every replica applies it within milliseconds.</p>
      <div class="scroll">
        <table>
          <thead><tr><th>Route</th><th>Client</th><th>Limit</th><th>Expires in</th><th>Reason</th><th></th></tr></thead>
          <tbody id="overrides"></tbody>
        </table>
      </div>
    </div>

    <div class="card" id="route-panel" hidden>
      <div class="row">
        <h2 id="route-title"></h2>
        <label class="muted"><input id="auto" type="checkbox" checked> refresh every 3 s</label>
      </div>
      <p id="route-summary" class="muted"></p>

      <h3>Look up one client</h3>
      <form id="lookup-form" class="lookup">
        <select id="lookup-key"><option value="">Pick an API key, or type a client below</option></select>
        <select id="lookup-tier"></select>
        <input id="lookup-client" placeholder="ip:203.0.113.7, jwt:user-42 or hdr:tenant-a">
        <button type="submit">Check budget</button>
      </form>
      <div id="lookup-result"></div>

      <h3>Clients with state in Redis, most limited first</h3>
      <div class="scroll">
        <table>
          <thead><tr><th>Client</th><th>Tier</th><th>Budget</th><th>Full again in</th><th></th></tr></thead>
          <tbody id="clients"></tbody>
        </table>
      </div>
      <p id="clients-note" class="muted"></p>
    </div>
  </section>
</main>
<script src="/_admin/app.js"></script>
</body>
</html>
`;

export const ADMIN_APP_CSS = `:root {
  --bg: #f6f7f9; --card: #ffffff; --text: #1b1f24; --muted: #5b6470; --line: #dde1e6;
  --accent: #2457c5; --ok: #1f7a3d; --warn: #a15c00; --bad: #b42318; --track: #e8ebef;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #111418; --card: #1a1f25; --text: #e7eaee; --muted: #9aa4b0; --line: #2c333b;
    --accent: #7aa2ff; --ok: #5cc287; --warn: #f0ae4c; --bad: #ff7b72; --track: #2c333b;
  }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--text); font: 14px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; }
header { padding: 16px; border-bottom: 1px solid var(--line); }
header h1 { margin: 0; font-size: 18px; }
main { max-width: 1100px; margin: 0 auto; padding: 16px; }
h2 { font-size: 16px; margin: 0; }
h3 { font-size: 14px; margin: 20px 0 8px; }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 8px; padding: 16px; margin-bottom: 16px; }
.row { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 8px; }
.muted { color: var(--muted); }
.error { background: var(--card); border: 1px solid var(--bad); color: var(--bad); border-radius: 8px; padding: 10px 12px; }
.scroll { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; }
th, td { text-align: left; padding: 8px; border-bottom: 1px solid var(--line); vertical-align: middle; white-space: nowrap; }
th { color: var(--muted); font-weight: 600; font-size: 12px; }
tbody tr.route { cursor: pointer; }
tbody tr.route:hover, tbody tr.selected { background: var(--track); }
code { font-size: 12px; }
form { display: flex; gap: 8px; flex-wrap: wrap; }
input, select, button { font: inherit; padding: 6px 10px; border-radius: 6px; border: 1px solid var(--line); background: var(--card); color: var(--text); }
input { min-width: 0; flex: 1 1 220px; }
button { cursor: pointer; border-color: var(--accent); color: var(--accent); }
button.link { border: none; padding: 0; }
button:disabled { opacity: .5; cursor: default; }
.badge { display: inline-block; padding: 1px 8px; border-radius: 999px; font-size: 12px; border: 1px solid currentColor; }
.badge.shadow { color: var(--warn); } .badge.enforce { color: var(--ok); } .badge.limited { color: var(--bad); }
.bar { display: inline-block; width: 120px; height: 8px; background: var(--track); border-radius: 4px; overflow: hidden; vertical-align: middle; margin-right: 8px; }
.bar > span { display: block; height: 100%; background: var(--ok); }
.bar > span.low { background: var(--warn); } .bar > span.empty { background: var(--bad); }
.badge.override { color: var(--accent); }
.override-form { margin-top: 10px; padding: 10px 12px; border: 1px dashed var(--line); border-radius: 6px; align-items: center; }
.override-form input.num { flex: 0 1 110px; }
.override-form input.reason { flex: 1 1 200px; }
.key-form { margin-bottom: 12px; }
.key-form input.reason { flex: 1 1 200px; }
.issued { margin: 0 0 12px; padding: 10px 12px; border: 1px solid var(--ok); border-radius: 6px; }
.issued code { font-size: 13px; word-break: break-all; white-space: normal; }
.badge.config { color: var(--muted); }
.result { margin-top: 10px; padding: 10px 12px; border: 1px solid var(--line); border-radius: 6px; display: flex; gap: 12px; align-items: center; flex-wrap: wrap; }
`;

export const ADMIN_APP_JS = `"use strict";
(function () {
  var TOKEN_KEY = "gateway-admin-token";
  var state = { token: "", overview: null, route: null, timer: null, lookup: null };
  var $ = function (id) { return document.getElementById(id); };

  function store(value) {
    try { value ? sessionStorage.setItem(TOKEN_KEY, value) : sessionStorage.removeItem(TOKEN_KEY); } catch (e) {}
  }
  function stored() {
    try { return sessionStorage.getItem(TOKEN_KEY) || ""; } catch (e) { return ""; }
  }

  function el(tag, text, className) {
    var node = document.createElement(tag);
    if (text !== undefined && text !== null) node.textContent = String(text);
    if (className) node.className = className;
    return node;
  }
  function seconds(ms) {
    if (!ms) return "now";
    var s = Math.ceil(ms / 1000);
    if (s < 120) return s + " s";
    if (s < 7200) return Math.ceil(s / 60) + " min";
    if (s < 172800) return Math.round(s / 360) / 10 + " h";
    return Math.round(s / 8640) / 10 + " days";
  }
  function overrideText(o) {
    return o.blocked ? "blocked" : o.limit + " / " + o.windowSeconds + " s";
  }
  function query(target) {
    return "tier=" + encodeURIComponent(target.tier) + "&client=" + encodeURIComponent(target.client);
  }
  function showError(message) {
    var box = $("error");
    box.textContent = message || "";
    box.hidden = !message;
  }

  function call(method, path, body) {
    var init = { method: method, headers: { Authorization: "Bearer " + state.token } };
    if (body) { init.headers["Content-Type"] = "application/json"; init.body = JSON.stringify(body); }
    return fetch("/_admin/api" + path, init).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (res.status === 401) { disconnect(); throw new Error("The token was not accepted."); }
        if (!res.ok) throw new Error(data.message || ("HTTP " + res.status));
        return data;
      });
    });
  }

  function countedBy(route) {
    var by = route.limitBy || { type: "auto" };
    if (by.type === "auto") return "API key, else IP";
    if (by.type === "ip") return "IP";
    if (by.type === "header") return "header " + by.header;
    return "JWT " + by.claim;
  }

  function renderOverview() {
    var o = state.overview;
    $("meta").textContent = "Instance " + o.instance + " \\u00b7 config " + o.config.version +
      " \\u00b7 Redis " + o.redis + " \\u00b7 " + o.routes.length + " routes";
    var body = $("routes");
    body.textContent = "";
    o.routes.forEach(function (r) {
      var tr = el("tr", null, "route" + (state.route === r.id ? " selected" : ""));
      tr.appendChild(el("td")).appendChild(el("code", r.path));
      tr.appendChild(el("td", r.limit + " / " + r.windowSeconds + " s"));
      tr.appendChild(el("td", r.algorithm));
      tr.appendChild(el("td", countedBy(r)));
      tr.appendChild(el("td")).appendChild(el("span", r.mode, "badge " + r.mode));
      var tiers = Object.keys(r.tiers).map(function (t) { return t + " " + r.tiers[t].limit + "/" + r.tiers[t].windowSeconds + "s"; });
      tr.appendChild(el("td", tiers.join(", ") || "none"));
      tr.addEventListener("click", function () { selectRoute(r.id); });
      body.appendChild(tr);
    });

    var keySelect = $("lookup-key");
    while (keySelect.options.length > 1) keySelect.remove(1);
    o.apiKeys.forEach(function (k) {
      var opt = el("option", k.name + " (" + k.tier + ")");
      opt.value = k.name;
      keySelect.appendChild(opt);
    });
    var tierSelect = $("lookup-tier");
    tierSelect.textContent = "";
    o.tiers.forEach(function (t) { var opt = el("option", "tier: " + t); opt.value = t; tierSelect.appendChild(opt); });
  }

  function budgetCell(c) {
    var td = el("td");
    var bar = el("span", null, "bar");
    var pct = c.limit ? Math.max(0, Math.min(100, (c.remaining / c.limit) * 100)) : 0;
    var fill = el("span", null, pct === 0 ? "empty" : pct < 25 ? "low" : "");
    fill.style.width = pct + "%";
    bar.appendChild(fill);
    td.appendChild(bar);
    td.appendChild(document.createTextNode(c.remaining + " of " + c.limit + " left"));
    return td;
  }

  function resetButton(target, label) {
    var button = el("button", "Reset");
    button.type = "button";
    button.addEventListener("click", function () {
      if (!window.confirm("Give " + label + " a full budget on this route now?")) return;
      button.disabled = true;
      call("POST", "/routes/" + encodeURIComponent(state.route) + "/reset", target)
        .then(function (result) { showError(""); showLookup(result); return loadClients(); })
        .catch(function (e) { showError(e.message); button.disabled = false; });
    });
    return button;
  }

  function renderLookup(c) {
    var box = $("lookup-result");
    box.textContent = "";
    if (!c) return;
    var line = el("div", null, "result");
    line.appendChild(el("strong", c.label));
    line.appendChild(el("span", "tier " + c.tier, "muted"));
    var bar = budgetCell(c);
    while (bar.firstChild) line.appendChild(bar.firstChild);
    line.appendChild(el("span", c.limited ? "limited, next request allowed in " + seconds(c.retryAfterMs) : c.tracked ? "full again in " + seconds(c.resetMs) : "full budget, no state in Redis", "muted"));
    if (c.tracked && !(c.override && c.override.blocked)) line.appendChild(resetButton({ tier: c.tier, client: c.client }, c.label));
    box.appendChild(line);
    if (c.override) {
      var active = el("div", null, "result");
      active.appendChild(el("span", "override", "badge override"));
      active.appendChild(el("span", overrideText(c.override) + ", expires in " + seconds(c.override.expiresInMs) +
        (c.override.reason ? " \u00b7 " + c.override.reason : "")));
      active.appendChild(removeButton(c.override));
      box.appendChild(active);
    }
    box.appendChild(overrideForm(c));
  }

  // The form that sets (or replaces) a temporary override for the client
  // shown in the lookup. Suggests double the current limit; 0 blocks.
  function overrideForm(c) {
    var form = el("form", null, "override-form");
    form.appendChild(el("span", c.override ? "Replace override:" : "Temporary limit:", "muted"));
    var limit = el("input", null, "num");
    limit.type = "number"; limit.min = "0"; limit.required = true;
    limit.value = String(c.override ? c.override.limit : Math.max(1, c.limit * 2));
    limit.title = "Requests per window. 0 blocks this client.";
    form.appendChild(limit);
    form.appendChild(el("span", "(0 blocks) for", "muted"));
    var duration = el("select");
    [["15 min", 900], ["1 hour", 3600], ["24 hours", 86400], ["7 days", 604800]].forEach(function (d, i) {
      var opt = el("option", d[0]); opt.value = String(d[1]); if (i === 2) opt.selected = true; duration.appendChild(opt);
    });
    form.appendChild(duration);
    var reason = el("input", null, "reason");
    reason.placeholder = "Reason (shown in the log and here)"; reason.maxLength = 200;
    form.appendChild(reason);
    var resetLabel = el("label", null, "muted");
    var resetBox = el("input");
    resetBox.type = "checkbox"; resetBox.checked = true;
    resetLabel.appendChild(resetBox);
    resetLabel.appendChild(document.createTextNode(" full budget now"));
    resetLabel.title = "Otherwise the client keeps what it already spent and refills at the new rate.";
    form.appendChild(resetLabel);
    var submit = el("button", "Apply");
    submit.type = "submit";
    form.appendChild(submit);
    form.addEventListener("submit", function (event) {
      event.preventDefault();
      var n = Number(limit.value);
      var label = n === 0 ? "Block " + c.label : "Set " + c.label + " to " + n + " requests per window";
      if (!window.confirm(label + " on this route for " + duration.options[duration.selectedIndex].text + "?")) return;
      submit.disabled = true;
      call("PUT", "/routes/" + encodeURIComponent(state.route) + "/overrides",
        { tier: c.tier, client: c.client, limit: n, durationSeconds: Number(duration.value), reason: reason.value, resetBudget: resetBox.checked })
        .then(function () { showError(""); return refreshLookup(); })
        .then(function () { loadOverrides(); loadClients(); })
        .catch(function (e) { showError(e.message); submit.disabled = false; });
    });
    return form;
  }

  function removeButton(o) {
    var button = el("button", "Remove");
    button.type = "button";
    button.addEventListener("click", function () {
      if (!window.confirm("Remove the override for " + o.label + " on route " + o.route + "? Its normal limit applies again at once.")) return;
      button.disabled = true;
      call("DELETE", "/routes/" + encodeURIComponent(o.route) + "/overrides?" + query(o))
        .then(function () { showError(""); return refreshLookup(); })
        .then(function () { loadOverrides(); loadClients(); })
        .catch(function (e) { showError(e.message); button.disabled = false; });
    });
    return button;
  }

  function refreshLookup() {
    var c = state.lookup;
    if (!c || c.route !== state.route) return Promise.resolve();
    return call("GET", "/routes/" + encodeURIComponent(c.route) + "/budget?" + query(c)).then(showLookup);
  }
  function showLookup(c) { state.lookup = c; renderLookup(c); }

  function loadOverrides() {
    return call("GET", "/overrides").then(function (data) {
      var body = $("overrides");
      body.textContent = "";
      if (data.overrides.length === 0) {
        var tr = el("tr");
        var td = el("td", "None active.", "muted");
        td.colSpan = 6;
        tr.appendChild(td);
        body.appendChild(tr);
      }
      data.overrides.forEach(function (o) {
        var tr = el("tr");
        tr.appendChild(el("td")).appendChild(el("code", o.route + (o.routeExists ? "" : " (not in config)")));
        var who = el("td");
        who.appendChild(el("div", o.label));
        who.appendChild(el("span", "tier " + o.tier, "muted"));
        tr.appendChild(who);
        tr.appendChild(el("td")).appendChild(el("span", overrideText(o), "badge " + (o.blocked ? "limited" : "override")));
        tr.appendChild(el("td", seconds(o.expiresInMs)));
        tr.appendChild(el("td", o.reason || "", "muted"));
        tr.appendChild(el("td")).appendChild(removeButton(o));
        body.appendChild(tr);
      });
    }).catch(function (e) { showError(e.message); });
  }

  function loadClients() {
    if (!state.route) return Promise.resolve();
    var routeId = state.route;
    return call("GET", "/routes/" + encodeURIComponent(routeId) + "/clients?max=100").then(function (data) {
      if (state.route !== routeId) return;
      showError("");
      var shadow = data.mode === "shadow";
      $("route-summary").textContent = data.total + " clients with state \\u00b7 " + data.limited +
        (shadow ? " would be limited (shadow mode: nobody is actually rejected)" : " limited right now");
      var body = $("clients");
      body.textContent = "";
      if (data.clients.length === 0) {
        var tr = el("tr");
        var td = el("td", "No client has used this route's budget yet.", "muted");
        td.colSpan = 5;
        tr.appendChild(td);
        body.appendChild(tr);
      }
      data.clients.forEach(function (c) {
        var tr = el("tr");
        var who = el("td");
        who.appendChild(el("div", c.label));
        if (c.limited) who.appendChild(el("span", shadow ? "would be limited" : "limited", "badge limited"));
        if (c.override) who.appendChild(el("span", "override " + overrideText(c.override), "badge override"));
        tr.appendChild(who);
        tr.appendChild(el("td", c.tier));
        tr.appendChild(budgetCell(c));
        tr.appendChild(el("td", seconds(c.resetMs)));
        tr.appendChild(el("td")).appendChild(resetButton({ tier: c.tier, client: c.client }, c.label));
        body.appendChild(tr);
      });
      $("clients-note").textContent = data.truncated
        ? "Showing results from the first " + data.scannedKeys + " Redis keys only. Use the lookup above for a specific client."
        : "";
    }).catch(function (e) { showError(e.message); });
  }

  function dateText(iso) {
    return iso ? iso.slice(0, 10) : "";
  }

  function tierSelect(tiers, current) {
    var select = el("select");
    tiers.forEach(function (t) {
      var opt = el("option", t === "default" ? "default (route limit)" : t);
      opt.value = t;
      if (t === current) opt.selected = true;
      select.appendChild(opt);
    });
    if (tiers.indexOf(current) < 0) {
      var missing = el("option", current + " (not in config)");
      missing.value = current; missing.selected = true; missing.disabled = true;
      select.appendChild(missing);
    }
    return select;
  }

  // The API keys card: issue, move between tiers, revoke. Keys from the
  // config file are listed too, read-only, so the operator sees every key
  // the gateway accepts in one table.
  function loadKeys() {
    if (!state.overview || !state.overview.keyIssuing) return Promise.resolve();
    return call("GET", "/keys").then(function (data) {
      $("keys-card").hidden = false;
      $("keys-count").textContent = data.managed + " issued (max " + data.max + ")";
      var issueTier = $("key-tier");
      var chosen = issueTier.value;
      issueTier.textContent = "";
      data.tiers.forEach(function (t) {
        var opt = el("option", "tier: " + (t === "default" ? "default (route limit)" : t));
        opt.value = t;
        if (t === chosen) opt.selected = true;
        issueTier.appendChild(opt);
      });
      var body = $("keys");
      body.textContent = "";
      if (data.keys.length === 0) {
        var empty = el("tr");
        var cell = el("td", "No API keys yet. Issue one above.", "muted");
        cell.colSpan = 6;
        empty.appendChild(cell);
        body.appendChild(empty);
      }
      data.keys.forEach(function (k) {
        var tr = el("tr");
        var who = el("td");
        who.appendChild(el("div", k.name));
        who.appendChild(el("code", k.sha256Prefix + "\u2026", "muted"));
        if (k.source === "config") { who.appendChild(document.createTextNode(" ")); who.appendChild(el("span", "config file", "badge config")); }
        tr.appendChild(who);
        var tierCell = el("td");
        if (k.source === "config") {
          tierCell.textContent = k.tier;
        } else {
          var select = tierSelect(data.tiers, k.tier);
          select.addEventListener("change", function () {
            if (!window.confirm("Move " + k.name + " to tier " + select.value + "? It starts on that tier's limits at once.")) { select.value = k.tier; return; }
            select.disabled = true;
            call("PATCH", "/keys/" + k.id, { tier: select.value })
              .then(function () { showError(""); return refreshOverview(); })
              .catch(function (e) { showError(e.message); select.disabled = false; select.value = k.tier; });
          });
          tierCell.appendChild(select);
        }
        tr.appendChild(tierCell);
        tr.appendChild(el("td", k.source === "config" ? "" : dateText(k.createdAt)));
        tr.appendChild(el("td", k.source === "config" ? "" : k.expiresAt ? "in " + seconds(k.expiresInMs) : "never"));
        tr.appendChild(el("td", k.note || "", "muted"));
        var actions = el("td");
        if (k.source !== "config") {
          var revoke = el("button", "Revoke");
          revoke.type = "button";
          revoke.addEventListener("click", function () {
            if (!window.confirm("Revoke " + k.name + "? Requests with this key are rejected on every replica within moments. This cannot be undone.")) return;
            revoke.disabled = true;
            call("DELETE", "/keys/" + k.id)
              .then(function () { showError(""); return refreshOverview(); })
              .catch(function (e) { showError(e.message); revoke.disabled = false; });
          });
          actions.appendChild(revoke);
        }
        tr.appendChild(actions);
        body.appendChild(tr);
      });
    }).catch(function (e) { showError(e.message); });
  }

  function refreshOverview() {
    return call("GET", "/overview").then(function (overview) {
      state.overview = overview;
      renderOverview();
      return loadKeys();
    });
  }

  function selectRoute(id) {
    state.route = id;
    $("route-panel").hidden = false;
    $("route-title").textContent = "Route " + id;
    showLookup(null);
    renderOverview();
    loadClients();
  }

  function tick() {
    if ($("auto").checked && state.route && !document.hidden) { loadClients(); loadOverrides(); }
  }

  function connect(token) {
    state.token = token;
    return call("GET", "/overview").then(function (overview) {
      store(token);
      state.overview = overview;
      $("login").hidden = true;
      $("app").hidden = false;
      showError("");
      renderOverview();
      if (overview.routes.length && !state.route) selectRoute(overview.routes[0].id);
      loadOverrides();
      loadKeys();
      if (!state.timer) state.timer = setInterval(tick, 3000);
    });
  }

  function disconnect() {
    store("");
    state.token = "";
    state.route = null;
    if (state.timer) { clearInterval(state.timer); state.timer = null; }
    $("app").hidden = true;
    $("login").hidden = false;
    $("meta").textContent = "Not connected";
    $("key-secret").textContent = "";
    $("key-issued").hidden = true;
  }

  $("login-form").addEventListener("submit", function (event) {
    event.preventDefault();
    connect($("token").value.trim()).catch(function (e) { showError(e.message); });
  });
  $("logout").addEventListener("click", disconnect);
  $("key-form").addEventListener("submit", function (event) {
    event.preventDefault();
    var expiry = $("key-expiry").value;
    var payload = { name: $("key-name").value.trim(), tier: $("key-tier").value, note: $("key-note").value };
    if (expiry) payload.expiresInDays = Number(expiry);
    call("POST", "/keys", payload).then(function (created) {
      showError("");
      $("key-secret").textContent = created.key;
      $("key-issued-meta").textContent = created.name + " \u00b7 tier " + created.tier + " \u00b7 " +
        (created.expiresAt ? "expires " + dateText(created.expiresAt) : "never expires") + " \u00b7 send it as the X-API-Key header";
      $("key-issued").hidden = false;
      $("key-name").value = ""; $("key-note").value = "";
      return refreshOverview();
    }).catch(function (e) { showError(e.message); });
  });
  $("key-copy").addEventListener("click", function () {
    var text = $("key-secret").textContent;
    var done = function () { $("key-copy").textContent = "Copied"; setTimeout(function () { $("key-copy").textContent = "Copy"; }, 1500); };
    if (navigator.clipboard) navigator.clipboard.writeText(text).then(done, function () {});
  });
  $("lookup-form").addEventListener("submit", function (event) {
    event.preventDefault();
    var key = $("lookup-key").value;
    var params = key
      ? "apiKey=" + encodeURIComponent(key)
      : "tier=" + encodeURIComponent($("lookup-tier").value) + "&client=" + encodeURIComponent($("lookup-client").value.trim());
    call("GET", "/routes/" + encodeURIComponent(state.route) + "/budget?" + params)
      .then(function (c) { showError(""); showLookup(c); })
      .catch(function (e) { showError(e.message); });
  });

  var saved = stored();
  if (saved) connect(saved).catch(function () { disconnect(); });
})();
`;
