export const DEFAULT_POLICY={dailyCapUsdc:5,perCallCapUsdc:0.5,approvalAboveUsdc:0.25,allowlist:['api.weather.example','api.prices.example','api.translate.example'],blockedCategories:['gambling','adult'],requireReceipt:true};
export function evaluate(policy,spentToday,req){
 const reasons=[];
 if(!policy.allowlist.includes(req.host))reasons.push('host not allowlisted');
 if(policy.blockedCategories.includes(req.category))reasons.push('category blocked');
 if(req.amountUsdc>policy.perCallCapUsdc)reasons.push('per-call cap exceeded');
 if(spentToday+req.amountUsdc>policy.dailyCapUsdc)reasons.push('daily cap exceeded');
 if(reasons.length)return{decision:'DENY',reasons};
 if(req.amountUsdc>policy.approvalAboveUsdc)return{decision:'NEEDS_APPROVAL',reasons:['above approval threshold']};
 return{decision:'ALLOW',reasons:['within policy']};
}
export function receiptHash(r){let h=2166136261;const s=JSON.stringify(r);for(let i=0;i<s.length;i++){h^=s.charCodeAt(i);h=Math.imul(h,16777619)}return (h>>>0).toString(16).padStart(8,'0')}
