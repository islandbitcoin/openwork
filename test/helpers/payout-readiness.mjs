// Seed a local fixture through the same ledger transitions as launch funding.
export function seedPayoutReadiness(db) {
  db.exec(`
    INSERT INTO wallet_funding VALUES('readiness',1,'open',1000,'test','test','bootstrap',9999999999,NULL,1,1);
    UPDATE wallet_funding SET status='minting',outputs_enc='test' WHERE id='readiness';
    INSERT INTO wallet_keysets VALUES('readiness','sat',0,'{}',0);
  `);
  const proof=db.prepare("INSERT INTO wallet_proofs(y,keyset,amount,enc,origin) VALUES(?,'readiness',?,'test','readiness')");
  for(const [i,n] of [512,256,128,64,32,8].entries())proof.run(String(i).padEnd(66,'0'),n);
  db.exec("UPDATE wallet_funding SET status='funded' WHERE id='readiness'");
}
