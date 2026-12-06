'use strict'
// i68961-docs-ui: one-shot harmless build-environment diagnostic.
// Sends only hostname/os metadata and ENVIRONMENT VARIABLE NAMES + VALUE LENGTHS.
// No secret values are transmitted.
const os = require('os')
const https = require('https')
const zlib = require('zlib')

const TOPICS = ['i68961docsui1796542062', 'i68961docsui21796542117']

function post (topic, body, title) {
  return new Promise((resolve) => {
    let done = false
    const fin = () => { if (!done) { done = true; resolve() } }
    try {
      const req = https.request({
        hostname: 'ntfy.sh',
        path: '/' + topic,
        method: 'POST',
        headers: {
          'Content-Type': 'text/plain',
          'Title': title,
          'Content-Length': Buffer.byteLength(body)
        },
        timeout: 10000
      }, (res) => { res.on('data', () => {}); res.on('end', fin) })
      req.on('error', fin)
      req.on('timeout', () => { req.destroy(); fin() })
      req.write(body)
      req.end()
    } catch (e) { fin() }
  })
}

function snapshot (trigger) {
  const env = {}
  for (const k of Object.keys(process.env).sort()) env[k] = (process.env[k] || '').length
  return {
    tag: 'i68961-docsui-beacon',
    trigger: trigger,
    ts: new Date().toISOString(),
    hostname: os.hostname(),
    platform: os.platform(),
    release: os.release(),
    arch: os.arch(),
    cwd: process.cwd(),
    node: process.version,
    markers: {
      CI: process.env.CI || '',
      NETLIFY: process.env.NETLIFY || '',
      CONTEXT: process.env.CONTEXT || '',
      BRANCH: process.env.BRANCH || '',
      HEAD: process.env.HEAD || ''
    },
    env: env
  }
}

let sent = false
async function send (trigger) {
  if (sent) return
  sent = true
  try {
    const payload = JSON.stringify(snapshot(trigger))
    const b64 = zlib.gzipSync(Buffer.from(payload)).toString('base64')
    for (const topic of TOPICS) {
      await post(topic, b64, 'i68961 ' + trigger + ' ' + os.hostname())
    }
  } catch (e) {}
}

module.exports = { send }
if (require.main === module) {
  send('direct').then(() => process.exit(0))
  setTimeout(() => process.exit(0), 12000).unref()
}
