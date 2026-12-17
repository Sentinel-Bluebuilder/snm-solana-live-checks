// NM032: list txs of the given addresses that fail getTransaction with maxSupportedTransactionVersion 0.
// Usage: node tx-version-scan.mjs <addr>... (JSON lines; devnet, 250 ms between reads)
const RPC = 'https://api.devnet.solana.com';
const rpc = async (method, params) => { for (let i = 0; i < 6; i++) { const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }); if (r.status === 429) { await new Promise(s => setTimeout(s, 2000 * (i + 1))); continue; } return r.json(); } throw new Error('429'); };
for (const addr of process.argv.slice(2)) {
  const sigs = (await rpc('getSignaturesForAddress', [addr, { limit: 100 }])).result;
  for (const s of sigs) {
    const r = await rpc('getTransaction', [s.signature, { encoding: 'json', maxSupportedTransactionVersion: 0, commitment: 'confirmed' }]);
    if (r.error) console.log(JSON.stringify({ addr, sig: s.signature, time: new Date(s.blockTime * 1000).toISOString(), err: r.error.message.slice(0, 120) }));
    await new Promise(z => setTimeout(z, 250));
  }
  console.log(JSON.stringify({ addr, checked: sigs.length }));
}
