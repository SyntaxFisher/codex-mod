import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { gzipSync } from "node:zlib";

import {
  Asar,
  Bundle,
  FOOTER_LABEL_RE,
  PROFILE_RESTART_DISPATCH_RE,
  ROOT_SCOPE_SITE_RE,
  USAGE_RESETS_MODAL_RE,
  captureRootScope,
  extractAnchorLabels,
  extractMessageLabels,
  extractProviderIcon,
  injectCodexUpdatesBridge,
  injectIntlBridge,
  injectOnboardingOverrideBridge,
  injectProfileRestartBridge,
  injectRateLimitStatusBridge,
  injectUsageResetsBridge,
  patchProviderHistory,
  switchesAccountsNatively,
  tagAnchorSites,
} from "../scripts/patcher.mjs";

/** Write an Electron archive holding `files`, keyed by their paths. */
function writeAsar(file, files) {
  const header = { files: {} };
  const data = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const parts = name.split("/");
    let node = header;
    for (const part of parts.slice(0, -1)) {
      node = node.files[part] ??= { files: {} };
    }
    const content = Buffer.from(text);
    node.files[parts.at(-1)] = { size: content.length, offset: String(offset) };
    data.push(content);
    offset += content.length;
  }
  const json = Buffer.from(JSON.stringify(header));
  const padded = Buffer.alloc(Math.ceil(json.length / 4) * 4);
  json.copy(padded);
  const pickle = Buffer.alloc(8 + padded.length);
  pickle.writeUInt32LE(4 + padded.length, 0);
  pickle.writeUInt32LE(json.length, 4);
  padded.copy(pickle, 8);
  const sizes = Buffer.alloc(8);
  sizes.writeUInt32LE(4, 0);
  sizes.writeUInt32LE(pickle.length, 4);
  fs.writeFileSync(file, Buffer.concat([sizes, pickle, ...data]));
}

describe("archives", () => {
  const resources = () => fs.mkdtempSync(path.join(os.tmpdir(), "codex-mod-asar-"));

  test("the renderer is read from app.asar when the bundle has no webview.asar", () => {
    const directory = resources();
    writeAsar(path.join(directory, "app.asar"), { "webview/assets/a.js": "inside", "package.json": "{}" });
    const renderer = new Asar(path.join(directory, "app.asar")).renderer();
    assert.deepEqual([...renderer.tree("webview/assets", ".js", "webview")].map(([n, d]) => [n, `${d}`]), [
      ["assets/a.js", "inside"],
    ]);
    fs.rmSync(directory, { recursive: true });
  });

  test("the renderer is read from the webview.asar next to app.asar", () => {
    const directory = resources();
    writeAsar(path.join(directory, "app.asar"), { "package.json": "{}" });
    writeAsar(path.join(directory, "webview.asar"), { "webview/assets/a.js": "beside" });
    const app = new Asar(path.join(directory, "app.asar"));
    const renderer = app.renderer();
    assert.equal(renderer.path, path.join(directory, "webview.asar"));
    assert.equal(`${renderer.read("webview/assets/a.js")}`, "beside");
    assert.notEqual(renderer.headerSha256, app.headerSha256);
    fs.rmSync(directory, { recursive: true });
  });
});

describe("provider history", () => {
  function history(quote) {
    return new Bundle("assets/app.js",
      'async listRecentThreads(){let p={modelProviders:null,archived:!1,originators:o},r=' +
      `this.client.sendRequest(${quote}thread/list${quote},p,{source:${quote}recent_threads${quote}})}` +
      `async function*a(i,n){do{let e=await i.sendRequest(${quote}thread/list${quote},` +
      '{archived:!0,cursor:n,limit:100,modelProviders:null,sortKey:"updated_at",useStateDbOnly:!0})}while(n)}');
  }

  for (const quote of ['"', '`']) {
    test(`recent and archived requests accept ${quote} strings`, () => {
      const bundle = history(quote);
      assert.ok(patchProviderHistory([bundle]));
      assert.ok(!bundle.text.includes("modelProviders:null"));
      assert.equal((bundle.text.match(/modelProviders:\[\]/g) ?? []).length, 2);
      assert.ok(patchProviderHistory([bundle]));
    });
  }

  test("recent requests through a listThreads callback are recognized", () => {
    const bundle = new Bundle("assets/app.js",
      'async function ii(e,t,{originators:n}){let s={sortKey:t,modelProviders:null,archived:!1,originators:n},' +
      'o=await e(s,{source:"recent_threads"});return o}' +
      'async function*a(i,n){let e=await i.sendRequest("thread/list",{archived:!0,cursor:n,modelProviders:null})}');
    assert.ok(patchProviderHistory([bundle]));
    assert.ok(!bundle.text.includes("modelProviders:null"));
  });

  test("recent requests with inline params that pick providers per host are recognized", () => {
    const bundle = new Bundle("assets/app.js",
      'async function ii(e,t,{isCloudHost:r}){let s=async(i,s)=>{let o=await e({limit:s,cursor:i,' +
      'modelProviders:r?null:[],archived:!1,useStateDbOnly:!0},{source:"recent_threads"});return o}}' +
      'async function*a(i,n){let e=await i.sendRequest("thread/list",{archived:!0,cursor:n,modelProviders:null})}');
    assert.ok(patchProviderHistory([bundle]));
    assert.ok(bundle.text.includes("modelProviders:r?null:[]"));
    assert.ok(bundle.text.includes("archived:!0,cursor:n,modelProviders:[]"));
  });

  test("both request paths must be recognized", () => {
    const bundle = history('"');
    bundle.text = bundle.text.replace("archived:!0", "archived:x");
    assert.equal(patchProviderHistory([bundle]), false);
  });
});

describe("matching", () => {
  test("a large embedded string does not match identifier suffixes", () => {
    const text = "A".repeat(100_000);
    for (const pattern of [FOOTER_LABEL_RE, USAGE_RESETS_MODAL_RE, PROFILE_RESTART_DISPATCH_RE, ROOT_SCOPE_SITE_RE]) {
      assert.equal(new RegExp(pattern.source).exec(text), null, pattern.source);
    }
  });

  test("the footer and usage patterns still match", () => {
    assert.notEqual(FOOTER_LABEL_RE.exec('x?a.formatMessage({id:"codex.profileFooter.openProfileMenu"'), null);
    assert.notEqual(
      USAGE_RESETS_MODAL_RE.exec(
        "(0,p.qf)(s,x.w,{initialAvailableCount:u.rate_limit_reset_credits?.available_count??0,isRateLimitReached:!0,",
      ),
      null,
    );
    assert.notEqual(
      USAGE_RESETS_MODAL_RE.exec(
        "p.q(s,x.w,{initialAvailableCount:u?.rate_limit_reset_credits?.available_count??0,isRateLimitReached:!0,",
      ),
      null,
    );
  });

  test("the usage report follows the compiler's directives", () => {
    const body = "let n=t.account_id||t.user_id;if(null==n)return;let r=t.rate_limit_upsell}";
    for (const directives of ["", '"use forget";', '"use strict";"use owl ic1:12";']) {
      const bundle = new Bundle("assets/async/1.js", `function f(e,t){${directives}${body}`);
      assert.ok(injectRateLimitStatusBridge([bundle]));
      assert.equal(bundle.text, `function f(e,t){${directives}globalThis.__codexReportRateLimits?.(t);${body}`);
    }
  });

  test("the profile button is tagged with its label built in place or by a hook", () => {
    const label = (condition) =>
      `u=${condition}?a.formatMessage({id:"codex.profileFooter.openProfileMenu",defaultMessage:"Open profile menu"}):` +
      'a.formatMessage({id:"codex.profileFooter.openSettings",defaultMessage:"Open settings"})';
    const button = (name) => `b=(0,r.jsxs)(sl,{className:m,"aria-label":${name},onClick:g,children:[y]})`;
    const tagged = (bundle, condition) =>
      bundle.text.includes(`(0,r.jsxs)(sl,{"data-codex-mod-anchor":${condition}?"profile-menu":"settings",className:m,`);
    const missing = (bundles) => tagAnchorSites(bundles).includes("profile-menu");

    const inline = new Bundle("assets/async/1.js", `${label("x")};${button("u")}`);
    assert.equal(missing([inline]), false);
    assert.ok(tagged(inline, "x"));

    const hook = new Bundle("assets/async/1.js", `${label("o")};p={hasProfileMenu:o,accountName:s,footerAriaLabel:u};return p`);
    const footer = new Bundle(
      "assets/async/2.js",
      `let{hasProfileMenu:X,accountName:n,footerAriaLabel:ep,canShowSignedOutSettings:ef}=h.B(e);${button("ep")}`,
    );
    assert.equal(missing([hook, footer]), false);
    assert.ok(tagged(footer, "X"));
    assert.equal(hook.changed, false);
  });
});

describe("bundles", () => {
  const CHUNK =
    'export const __webpack_modules__={aB1(e,t,n){var p=n("X6Vn"),x=n("jn9r");' +
    "function o(){(0,p.qf)(s,x.w,{initialAvailableCount:u.rate_limit_reset_credits" +
    "?.available_count??0,isRateLimitReached:!0,a:1})}}," +
    'Cd2(e,t,r){var tH=r("Zz9q");function dr(e){tH.O1.dispatchMessage(' +
    '"codex-app-server-restart",{hostId:e,intent:"restart",errorMessage:null})}}};';

  test("imports resolve within the enclosing module", () => {
    const bundle = new Bundle("assets/async/1.js", CHUNK);
    const site = CHUNK.indexOf("(0,p.qf)");
    assert.equal(bundle.importId(site, "p"), "X6Vn");
    assert.equal(bundle.importId(site, "x"), "jn9r");
    const restart = CHUNK.indexOf("function dr");
    assert.equal(bundle.requireName(restart), "r");
    assert.equal(bundle.importId(restart, "p"), null);
  });

  test("bridges open modules through the published require", () => {
    const scope = "function E(e){let t=(0,c.c)(4),{children:n}=e,o=(0,a.gh)(j.u),l=1;o.get(nt.Dj).forEach(dr)}";
    const bundles = [new Bundle("assets/async/1.js", CHUNK + scope)];
    assert.ok(injectProfileRestartBridge(bundles));
    assert.ok(captureRootScope(bundles));
    assert.ok(injectUsageResetsBridge(bundles));
    const { text } = bundles[0];
    assert.ok(text.includes("globalThis.__codexRequire??=r;"));
    assert.ok(text.includes('(0,r("X6Vn").qf)(t,r("jn9r").w,'));
    assert.ok(text.includes("globalThis.__codexScope=(0,a.gh)(j.u)"));
  });

  test("bridges resolve direct calls and getter exports", () => {
    const chunk = CHUNK.replace("(0,p.qf)", "p.qf").replace(
      'tH.O1.dispatchMessage("codex-app-server-restart",',
      "tH.restart(",
    );
    const scope = "function E(e){let t=(0,c.c)(4),{children:n}=e,o=a.g(j.u),l=1;o.get(nt.Dj).forEach(dr)}";
    const atoms = 'A(e,t,n){var a=n("Store");let d=a.m("electron:onboarding-override","auto");n.d(t,{_:()=>d})}';
    const button = 'B(e,t,n){var b=n("Services");b.appServices.appUpdates?.installUpdate(Date.now())}';
    const bundle = new Bundle("assets/async/1.js", chunk + scope + `var modules={${atoms},${button}}`);
    assert.ok(injectProfileRestartBridge([bundle]));
    assert.ok(captureRootScope([bundle]));
    assert.ok(injectUsageResetsBridge([bundle]));
    assert.ok(injectOnboardingOverrideBridge([bundle]));
    assert.ok(injectCodexUpdatesBridge([bundle]));
    assert.ok(bundle.text.includes('tH.restart({hostId:"local",intent:"restart"})'));
    assert.ok(bundle.text.includes("globalThis.__codexScope=a.g(j.u)"));
    assert.ok(bundle.text.includes('(0,r("X6Vn").qf)(t,r("jn9r").w,'));
    assert.ok(bundle.text.includes('let a=r("A")._;'));
    assert.ok(bundle.text.includes('globalThis.__codexRequire?.("Services").appServices'));
  });

  test("the intl bridge publishes the app's provider in either shape but not the widgets' copy", () => {
    const published = (text) => {
      const bundle = new Bundle("assets/async/1.js", text);
      return injectIntlBridge([bundle]) ? bundle.text : null;
    };
    const component =
      "t.prototype.render=function(){return h(this.state.intl),a.createElement(l.K,{value:this.state.intl},this.props.children)}," +
      't.displayName="IntlProvider"';
    assert.ok(published(component).includes("{value:(globalThis.__codexIntl=this.state.intl)},this.props.children"));
    const render = "c(n.current),(0,s.jsx)(m,{value:n.current,children:e.children})}";
    const name = 'M.displayName="MemoizedFormattedMessage",T.displayName="IntlProvider"';
    const shared = `function T(e){return i.current&&f(i.current,h)||(i.current=h,n.current=C(h,r.current)),${render}${name}`;
    assert.ok(published(shared).includes("{value:(globalThis.__codexIntl=n.current),children:e.children}"));
    const inlined = `function T(e){return i.current=h,n.current=((e,t)=>({...o,$t:p.bind(null,e,t)}))(h,r.current)),${render}${name}`;
    assert.equal(published(inlined), null);
  });

  test("the restart bridge also calls Codex's restart helper", () => {
    const chunk = CHUNK.replace(
      'tH.O1.dispatchMessage("codex-app-server-restart",{hostId:e,',
      "(0,tH.LX)({hostId:e,",
    );
    const bundles = [new Bundle("assets/async/1.js", chunk)];
    assert.ok(injectProfileRestartBridge(bundles));
    assert.ok(
      bundles[0].text.includes(
        'globalThis.__codexRequire??=r;globalThis.__codexProfileRestart=()=>{(0,tH.LX)({hostId:"local",intent:"restart"});return!0};',
      ),
    );
  });

  test("module factories written as function properties are recognized", () => {
    const chunk = CHUNK.replace("aB1(e,t,n){", "aB1:(function(e,t,n){").replace("Cd2(e,t,r){", "Cd2:(function(e,t,r){");
    const bundle = new Bundle("assets/async/1.js", chunk);
    assert.equal(bundle.importId(chunk.indexOf("(0,p.qf)"), "p"), "X6Vn");
    assert.equal(bundle.requireName(chunk.indexOf("function dr")), "r");
  });
});

describe("sign-in screen", () => {
  const button = (id, label) =>
    '(0,l.jsx)("button",{className:"flex h-[46px] w-full",type:"button",onClick:()=>$("x"),' +
    `children:(0,l.jsx)(u.A,{id:"${id}",defaultMessage:"${label}"})})`;
  const SIGN_IN =
    'aB1:(function(e,t,n){var l=n("Ab12"),u=n("Cd34");let e7=(0,l.jsxs)("div",{children:[R&&(null!=eV&&eV.length>0?' +
    `(0,l.jsxs)(l.Fragment,{children:[eV.map(f),${button("electron.onboarding.login.browserSession.otherAccount", "Use another account")}]}):` +
    '(0,l.jsxs)("button",{className:"flex h-[48px]",type:"button",onClick:()=>$(),children:[(0,l.jsx)(eY.A,{}),' +
    '(0,l.jsx)(u.A,{id:"electron.onboarding.login.chatgpt.continueToSignIn",defaultMessage:"Continue to sign in"})]})),' +
    'ed?(0,l.jsx)("button",{className:"flex h-[46px]",type:"button",onClick:en,children:ec?' +
    '(0,l.jsx)(u.A,{id:"electron.onboarding.login.apikey.open.welcomeV2",defaultMessage:"Sign in another way"}):' +
    '(0,l.jsx)(u.A,{id:"electron.onboarding.login.apikey.open.explicit.welcomeV2",defaultMessage:"Sign in with an API key"})}):null]})})';

  test("every button of the sign-in stack is tagged, with and without browser sessions", () => {
    const bundle = new Bundle("assets/async/2.js", SIGN_IN);
    assert.deepEqual(tagAnchorSites([bundle]), ["profile-menu"]);
    const tags = [...bundle.text.matchAll(/"data-codex-mod-anchor":"([^"]+)"/g)].map((match) => match[1]);
    assert.deepEqual(tags, ["sign-in-other-account", "sign-in", "sign-in-alternative"]);
    assert.ok(bundle.text.includes('(0,l.jsx)("button",{"data-codex-mod-anchor":"sign-in-other-account",className:"flex h-[46px]'));
  });

  test("buttons rendered through Codex's Button component are tagged", () => {
    const text = SIGN_IN.replace(/\("button",\{className:"[^"]*",type:"button",/g, "(v.$,{...tu,");
    const bundle = new Bundle("assets/async/2.js", text);
    assert.deepEqual(tagAnchorSites([bundle]), ["profile-menu"]);
    const tags = [...bundle.text.matchAll(/"data-codex-mod-anchor":"([^"]+)"/g)].map((match) => match[1]);
    assert.deepEqual(tags, ["sign-in-other-account", "sign-in", "sign-in-alternative"]);
    assert.ok(bundle.text.includes('(0,l.jsx)(v.$,{"data-codex-mod-anchor":"sign-in-other-account",...tu,'));
  });

  test("the onboarding override is published through the root scope", () => {
    const host = 'Cd2(e,t,r){var tH=r("Zz9q");function dr(e){tH.O1.dispatchMessage(' +
      '"codex-app-server-restart",{hostId:e,intent:"restart",errorMessage:null})}}';
    const atoms = 'bdDz:(function(e,t,n){var o=n("Nwp9");let d=(0,o.m3)("electron:onboarding-override","auto"),' +
      'c=(0,o.m3)("electron:onboarding-welcome-pending",!1);n.d(t,{},{$T:c,_m:d,pi:c})})';
    const next = 'Next(e,t,n){let d=n("Other");n.d(t,{},{wrong:d})}';
    for (const getters of ["{}", "{other:()=>o.value}"]) {
      const module = atoms.replace("{}", getters);
      const bundles = [new Bundle("assets/async/1.js", `{${host},${module},${next}}`)];
      assert.ok(injectProfileRestartBridge(bundles));
      assert.ok(injectOnboardingOverrideBridge(bundles));
      assert.ok(bundles[0].text.includes('let a=r("bdDz")._m;'));
    }
    const missing = new Bundle("assets/async/1.js", `{${host},${atoms.replace("_m:d,", "")},${next}}`);
    assert.ok(injectProfileRestartBridge([missing]));
    assert.equal(injectOnboardingOverrideBridge([missing]), false);
  });

  test("Codex's updater is published through the module its update button uses", () => {
    const host = 'Cd2(e,t,r){var tH=r("Zz9q");function dr(e){tH.O1.dispatchMessage(' +
      '"codex-app-server-restart",{hostId:e,intent:"restart",errorMessage:null})}}';
    const button = 'p4qq(e,t,a){var l=a("GaA7");function v(){return()=>void l.appServices.appUpdates?.installUpdate()}}';
    const bundles = [new Bundle("assets/async/1.js", `{${host},${button}}`)];
    assert.ok(injectProfileRestartBridge(bundles));
    assert.ok(injectCodexUpdatesBridge(bundles));
    assert.ok(bundles[0].text.includes('globalThis.__codexRequire?.("GaA7").appServices?.appUpdates??null;'));
  });
});

describe("locale catalogs", () => {
  const gzipJson = (value) => gzipSync(Buffer.from(JSON.stringify(value)));

  test("labels are read by message id from every locale", () => {
    const keys = ["other.message", "codex.profileFooter.openProfileMenu"];
    const files = new Map([
      ["assets/locales/keys.ab12.json.codex-gzip", gzipJson(keys)],
      ["assets/locales/de-DE.keys.ab12.0f0f.json.codex-gzip", gzipJson(["Andere", "Profilmenü öffnen"])],
      ["assets/locales/es-419.keys.ab12.1e1e.json.codex-gzip", gzipJson(["Otro", "Abrir menú de perfil"])],
      ["assets/locales/fr-FR.keys.cd34.2d2d.json.codex-gzip", gzipJson(["Autre", "Ouvrir"])],
    ]);
    const labels = extractAnchorLabels(files);
    assert.deepEqual(labels["codex.profileFooter.openProfileMenu"], ["Profilmenü öffnen", "Abrir menú de perfil"]);
    assert.deepEqual(labels["electron.onboarding.login.chatgpt.continueToSignIn"], []);
  });

  test("labels are read from locale chunks of builds without gzipped catalogs", () => {
    const chunk = (messages) =>
      Buffer.from(`export const __webpack_modules__={MXyc(i){i.exports=JSON.parse('${JSON.stringify(messages)}')}};`);
    const files = new Map([
      ["assets/async/1.js", chunk({ "codex.profileFooter.openProfileMenu": "Profilmenü öffnen", "x.settings": "Einstellungen" })],
      ["assets/async/2.js", chunk({ "codex.profileFooter.openProfileMenu": "Ouvrir le menu", "x.settings": "Paramètres" })],
      ["assets/async/3.js", Buffer.from('(0,u.A)({id:"x.settings",defaultMessage:"Settings"})')],
    ]);
    assert.deepEqual(extractMessageLabels(files, ["x.settings"]), { "x.settings": ["Einstellungen", "Paramètres"] });
    assert.deepEqual(extractAnchorLabels(files)["codex.profileFooter.openProfileMenu"], ["Profilmenü öffnen", "Ouvrir le menu"]);
  });
});

describe("extractProviderIcon", () => {
  const signIn = Buffer.from(
    'let eF=n("x2lX"),eH=n("HOLv");function g(){return(0,l.jsxs)(w.$,{children:[(0,l.jsx)(eH.I,{asset:eF.K,className:"shrink-0"}),' +
      '(0,l.jsx)(u.A,{id:"electron.onboarding.login.gateway.open",defaultMessage:"Gateway or custom provider"})]})}',
  );
  const icons = (body) =>
    Buffer.from(`{},x2lX(e,t,n){let r=(0,n("ESTr").a)({name:"some-icon-16",canvas:{width:16},body:'${body}'})}`);

  test("takes the paths of the icon the gateway sign-in button renders", () => {
    const body = '<path d="M3 13.5h1" fill="currentColor"/> <path d="M4 2h8Z" fill-rule="evenodd" clip-rule="evenodd" fill="currentColor"/>';
    assert.equal(extractProviderIcon(new Map([["a.js", signIn], ["b.js", icons(body)]])), body);
  });

  test("joins a body that the build splits into an array", () => {
    const parts = ['<path d="M3 13.5h1" fill="currentColor"/> ', '<path d="M4 2h8Z" fill="currentColor"/>'];
    const split = Buffer.from(
      `{},x2lX(e,t,n){let r=(0,n("Bl13").a)({name:"some-icon-16",canvas:{width:16},body:[${parts.map((part) => `'${part}'`).join(",")}]})}`,
    );
    assert.equal(extractProviderIcon(new Map([["a.js", signIn], ["b.js", split]])), parts.join("").trim());
  });

  test("refuses markup other than plain paths", () => {
    for (const body of ['<path d="M0 0" onload="alert(1)"/>', '<path d="M0 0"/><script>alert(1)</script>']) {
      assert.equal(extractProviderIcon(new Map([["a.js", signIn], ["b.js", icons(body)]])), null);
    }
  });

  test("reports a build without the button or its icon", () => {
    assert.equal(extractProviderIcon(new Map([["b.js", icons('<path d="M0 0"/>')]])), null);
    assert.equal(extractProviderIcon(new Map([["a.js", signIn]])), null);
  });
});

describe("native account switch", () => {
  const windowManager = "refreshAccountWindows(e,t){return this.accountWindows.refresh(e,t)}";
  const managers = "suspendForAccountSwitch(){this.accountSwitching=!0}";

  test("is detected when the main process replaces windows and suspends its managers", () => {
    assert.ok(switchesAccountsNatively([Buffer.from(windowManager), Buffer.from("a"), Buffer.from(managers)]));
  });

  test("needs both", () => {
    assert.ok(!switchesAccountsNatively([Buffer.from(windowManager)]));
    assert.ok(!switchesAccountsNatively([Buffer.from(managers)]));
    assert.ok(!switchesAccountsNatively([]));
  });
});
