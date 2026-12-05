import assert from 'node:assert/strict'
import {bech32} from '@scure/base'
import {createNewMintKeys,serializeMintKeys,createBlindSignature,createDLEQProof,pointFromHex,getPubKeyFromPrivKey,hashToCurve} from '@cashu/cashu-ts'
import {yOf} from '../../src/funding.js'
const hex=b=>Buffer.from(b).toString('hex')
const int5=(n,len)=>Array.from({length:len},(_,i)=>Math.floor(n/32**(len-1-i))%32)
export function invoice(sats,time,salt){
 return bech32.encode('lnbc'+(sats*10)+'n',[...int5(Math.floor(time/1000),7),1,1,20,...bech32.toWords(Buffer.alloc(32,salt)),...Array(104).fill(0)],2000)
}
export class Fake{
 constructor(){this.n=0;this.quotes=new Map();this.saved=new Map();this.issues=0;this.now=Date.now();this.ks=createNewMintKeys(16,undefined,{versionByte:0,unit:'sat'});const id=this.ks.keysetId,keys=serializeMintKeys(this.ks.pubKeys);this.k={id,keys,toMintKeyset:()=>({id,unit:'sat',input_fee_ppk:0}),toMintKeys:()=>({id,keys})};this.mint={restore:async({outputs})=>({outputs,signatures:outputs.map(o=>this.saved.get(o.B_))})}}
 getMintInfo(){return {isSupported:()=>({disabled:false,params:[{method:"bolt11",unit:"sat",min_amount:1,max_amount:10000000}]}),maxArrayLength:1000}}
 async loadMint(){}
 async createLockedMintQuote(amount,pubkey){const quote='q'+ ++this.n,q={amount,unit:'sat',pubkey,quote,state:'UNPAID',expiry:Math.floor(this.now/1000)+3600,request:invoice(amount+(this.badEncoded?1:0),this.now,this.n)};this.quotes.set(quote,q);return {...q}}
 async checkMintQuoteBolt11(q){return {...this.quotes.get(q),...this.override}}
 getKeyset(){return this.k}
 async prepareMint(_,amount,q,auth,ot){assert.equal(hex(getPubKeyFromPrivKey(Buffer.from(auth.privkey,'hex'))),q.pubkey);return {q,outputData:ot.data}}
 async completeMint({q,outputData}){
  const actual=this.quotes.get(q.quote);if(actual.state==='ISSUED')throw Error('already issued')
  this.issues++;actual.state='ISSUED'
  const proofs=outputData.map(o=>{const {amount,id,B_}=o.blindedMessage,priv=this.ks.privKeys[Number(amount.toString())],B=pointFromHex(B_),sig=createBlindSignature(B,priv,id),d=createDLEQProof(B,priv);const wire={id,amount,C_:sig.C_.toHex(true),dleq:{e:hex(d.e),s:hex(d.s)}};this.saved.set(B_,wire);return o.toProof(wire,this.k)})
  if(this.drop)throw Error('Response lost')
  if(this.noDleq)delete proofs[0].dleq
  return proofs
 }
 async checkProofsStates(ps){return ps.map(p=>({Y:yOf(p),state:this.spent?'SPENT':'UNSPENT'}))}
}

// A melt stub that verifies each spent note against the fake mint's keys and
// returns signed change, as the campaign payout test does.
export function meltMint(w,amount){
 const spent=new Set()
 return {
  restore:async()=>({outputs:[],signatures:[]}),
  getKeySets:async()=>({keysets:[{...w.k.toMintKeyset(),active:true}]}),
  createMeltQuoteBolt11:async({request})=>({quote:'payout-1',request,amount,unit:'sat',fee_reserve:1,state:'UNPAID',expiry:Math.floor(w.now/1000)+3600}),
  meltBolt11:async({inputs,outputs})=>{
   for(const p of inputs){
    const y=hashToCurve(new TextEncoder().encode(p.secret)),k=BigInt('0x'+Buffer.from(w.ks.privKeys[p.amount.toString()]).toString('hex'))
    assert.equal(y.multiply(k).toHex(true),p.C);assert.ok(!spent.has(p.secret));spent.add(p.secret)
   }
   let left=inputs.reduce((s,p)=>s+Number(p.amount.toString()),0)-amount-1;assert.ok(left>=0)
   const change=[]
   for(let v=1;left;v*=2,left=Math.floor(left/2))if(left%2){
    const o=outputs[change.length],B=pointFromHex(o.B_),priv=w.ks.privKeys[v],sig=createBlindSignature(B,priv,w.k.id),dleq=createDLEQProof(B,priv)
    change.push({id:w.k.id,amount:v,C_:sig.C_.toHex(true),dleq:{s:Buffer.from(dleq.s).toString('hex'),e:Buffer.from(dleq.e).toString('hex')}})
   }
   return {state:'PAID',quote:'payout-1',change}
  }
 }
}
