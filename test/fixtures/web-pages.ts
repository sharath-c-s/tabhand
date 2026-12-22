/** One HTML page that exercises every emitter rule: chrome to drop, content to keep. */
export const PAGE = `<!doctype html>
<html><head><title>Fixture page</title><style>.x{color:red} css-rule</style><script>tracking()</script></head>
<body>
<nav><a href="/">Home menu</a></nav>
<div>Side noise outside main</div>
<main>
  <h1>Release notes</h1>
  <p>Intro with a <a href="https://example.com/link">link</a> and <code>code</code>.</p>
  <ul><li>first item<ul><li>nested item</li></ul></li><li>second item</li></ul>
  <blockquote>quoted words</blockquote>
  <pre>line one
  line two</pre>
  <table><tr><th>Name</th><th>Value</th></tr><tr><td>alpha</td><td>1</td></tr></table>
  <p hidden>hidden text</p>
  <p aria-hidden="true">aria hidden</p>
  <p style="display: none">styled away</p>
  <svg><text>svg text</text></svg>
  <noscript>no script</noscript>
  <iframe>iframe text</iframe>
  <form><button>Subscribe</button></form>
  <aside>Sidebar ad</aside>
  <p>${"Body text that makes the main element the bulk of the page. ".repeat(8)}</p>
</main>
<footer>Footer links</footer>
</body></html>`;

const wrap = (title: string, body: string): string => `<html><head><title>${title}</title></head><body>${body}</body></html>`;

/** Small challenge pages, one per vendor. */
export const challengeFixtures = {
  cloudflare: wrap("Just a moment...", `<div>Checking your browser</div><script src="/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1"></script>`),
  akamai: wrap("Access Denied", `<h1>Access Denied</h1><p>You don't have permission to access "http://x.test/" on this server.</p><p>Reference #18.2d351ab8.1557333295.a4e16ab</p>`),
  datadome: wrap("x.test", `<script>var dd={host:'geo.captcha-delivery.com'}</script><iframe src="https://geo.captcha-delivery.com/captcha/"></iframe>`),
  perimeterx: wrap("Please verify", `<div id="px-captcha"></div><script src="https://client.perimeterx.net/PX/main.min.js"></script>`),
  anubis: wrap("Making sure you're not a bot!", `<p>Protected by Anubis</p><script id="anubis_version" type="application/json">"1.0"</script>`),
};
