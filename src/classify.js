// Heuristic classifier for likely x402/MPP agent payments on Stellar.
// Honest by design: Horizon does not label x402 settlements, so we score signals
// and expose the score + reasons instead of claiming certainty.
export function classifyOp(op){
 const reasons=[];let score=0;
 const changes=op.asset_balance_changes||[];
 const STABLES=['USDC','EURC','USDT0','USDE','MGUSD','YLDS','PYUSD'];
 const usdc=changes.filter(c=>STABLES.includes((c.asset_code||'').toUpperCase()));
 if(op.type==='payment'&&STABLES.includes((op.asset_code||'').toUpperCase()))usdc.push({asset_code:op.asset_code,amount:op.amount});
 if(op.type==='invoke_host_function'){score+=2;reasons.push('Soroban invoke (SAC transfer shape)')}
 if(usdc.length){score+=3;reasons.push('stablecoin balance change')}
 const amounts=usdc.map(c=>Math.abs(parseFloat(c.amount||'0'))).filter(Boolean);
 const amt=amounts.length?Math.max(...amounts):0;
 if(amt>0&&amt<=1){score+=2;reasons.push('micropayment <= $1')}
 else if(amt>1&&amt<=25){score+=1;reasons.push('small payment <= $25')}
 if(op.type==='payment'&&usdc.length){score+=1;reasons.push('classic USDC payment')}
 const label=score>=6?'LIKELY_AGENT_PAYMENT':score>=4?'POSSIBLE_AGENT_PAYMENT':'OTHER';
 return{score,label,reasons,amountUsdc:amt||null};
}
export function aggregate(ops){
 const byType={},byLabel={};let usdcVolume=0,likely=0;
 for(const op of ops){byType[op.type]=(byType[op.type]||0)+1;const c=classifyOp(op);byLabel[c.label]=(byLabel[c.label]||0)+1;
  if(c.label==='LIKELY_AGENT_PAYMENT'){likely++;usdcVolume+=c.amountUsdc||0}}
 return{total:ops.length,byType,byLabel,likely,usdcVolume:+usdcVolume.toFixed(4)};
}
