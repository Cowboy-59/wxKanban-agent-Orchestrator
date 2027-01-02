import { pathToFileURL } from 'url';

const html = process.argv[2];
const out = process.argv[3];

// puppeteer is optional: only this render step needs it, so it is loaded here and not at the top.
// Only puppeteer itself being absent is reported as missing; any other load error is thrown as is.
let puppeteer;
try {
  ({ default: puppeteer } = await import('puppeteer'));
} catch (err) {
  const missing = err?.code === 'ERR_MODULE_NOT_FOUND' && err.message.includes("package 'puppeteer'");
  if (!missing) throw err;
  process.stderr.write(
    'render.mjs: the puppeteer package is not installed, so nothing was rendered. Install it with: npm install puppeteer\n',
  );
  process.exit(1);
}

const browser = await puppeteer.launch({ headless: 'new' });
const page = await browser.newPage();
await page.setViewport({ width: 1016, height: 760, deviceScaleFactor: 2 });
await page.goto(pathToFileURL(html).href, { waitUntil: 'networkidle0' });
await page.screenshot({ path: out });
await browser.close();
console.log('rendered', out);
