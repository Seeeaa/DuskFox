// Liveness only: missing login or an unavailable message service is not process failure.
const fs = require('node:fs');
const path = require('node:path');
(async () => {
  const token = process.env.QQ_BRIDGE_TOKEN || fs.readFileSync(
    path.join(process.env.QQ_BRIDGE_DATA_DIR || '/bridge-data', 'admin.token'), 'utf8').trim();
  const response = await fetch('http://127.0.0.1:16082/health', {
    headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(2500),
  });
  const report = await response.json();
  process.exitCode = response.ok && report.ok === true ? 0 : 1;
})().catch(() => { process.exitCode = 1; });
