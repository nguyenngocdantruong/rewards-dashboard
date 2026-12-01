#!/usr/bin/env python3
"""Independent Python replay + exact small DP + SciPy MILP lower-bound verification.
Run with a Python environment containing scipy. No production data is modified.
"""
import csv, json, math, pathlib, subprocess, time
from functools import lru_cache
import numpy as np
from scipy.optimize import milp, Bounds, LinearConstraint
ROOT = pathlib.Path(__file__).resolve().parents[2]
OUT = ROOT / 'docs' / 'reward-planner-verification'
OUT.mkdir(parents=True, exist_ok=True)
js = """
const p=require('./reward-dashboard-back/lib/planner');
const now=Date.parse('2026-01-01T00:00:00Z');
const cs=[4261,3932,2376,458,1605,1104,1069,975].map((balance,i)=>({id:'cluster-'+(i+1),name:'Cluster '+(i+1),balance,selected:true,producing:true,redeemable:true,active:true,dailyPoints:null,balanceUpdatedAt:new Date(now).toISOString()}));
const config={...p.DEFAULTS,supportBudget:45};
console.log(JSON.stringify({assumptions:'Synthetic user sample. Day 0 redemption; continuous deterministic income; no stockpile; 45 point budget; no actual earned history supplied.',clusters:cs,config,report:p.analyze(cs,config,now),runs:p.STRATEGIES}));
"""
data = json.loads(subprocess.check_output(['node','-e',js],cwd=ROOT))
cs, cfg = data['clusters'], data['config']
balances = {c['id']:c['balance'] for c in cs}
day = 0
for t in data['report']['plan']['transactions']:
    assert t['status']=='planned'
    for c in cs:
        balances[c['id']] += cfg['averageDailyPoints']*(t['day']-day)
    day=t['day']
    assert math.isclose(balances[t['clusterId']], t['before'], abs_tol=1e-6)
    assert t['before']+t['support'] >= t['cost']
    assert t['rewardId']=='basic' or t['support']==0
    balances[t['clusterId']] += t['support']-t['cost']
    assert all(v>=0 for v in balances.values())
    for key,value in balances.items():
        assert math.isclose(value,t['balances'][key],abs_tol=1e-6)
    assert math.isclose(t['expiresDay']-t['day'],cfg['rewardDurationDays'])
# Exact DP for the first four basic deadlines, independent of JS policy.
@lru_cache(None)
def dp(b, remaining):
    if not remaining:return 0
    affordable=any(v>=cfg['basicRewardCost'] for v in b)
    best=math.inf
    for i,v in enumerate(b):
        support=max(0,cfg['basicRewardCost']-v)
        if affordable and support:continue
        after=list(b);after[i]+=support-cfg['basicRewardCost']
        after=tuple(x+cfg['averageDailyPoints']*cfg['rewardDurationDays'] for x in after)
        best=min(best,support+dp(after,remaining-1))
    return best
start=time.perf_counter();dp_min=dp(tuple(c['balance'] for c in cs),4);dp_ms=(time.perf_counter()-start)*1000
# MILP relaxation: binary redemption x[i,k], continuous support s[i,k].
# One basic per deadline; each wallet independently nonnegative at every prefix.
# Allowing support earlier is a relaxation: its optimum is a valid lower bound.
n=len(cs);K=4;N=n*K;A=[];low=[];high=[]
for k in range(K):
    row=np.zeros(2*N)
    for i in range(n):row[i*K+k]=1
    A.append(row);low.append(1);high.append(1)
for i,c in enumerate(cs):
    for k in range(K):
        row=np.zeros(2*N)
        for j in range(k+1):row[i*K+j]=cfg['basicRewardCost'];row[N+i*K+j]=-1
        A.append(row);low.append(-np.inf);high.append(c['balance']+k*cfg['rewardDurationDays']*cfg['averageDailyPoints'])
start=time.perf_counter()
result=milp(np.r_[np.zeros(N),np.ones(N)],integrality=np.r_[np.ones(N),np.zeros(N)],bounds=Bounds(np.zeros(2*N),np.r_[np.ones(N),np.full(N,np.inf)]),constraints=LinearConstraint(np.array(A),low,high),options={'time_limit':30})
assert result.success, result.message
assert round(result.fun,6)==dp_min==45
# Check certificate's first uses and return gain mathematically.
cert=data['report']['plan']['firstCertificate']
tx=next(t for t in data['report']['plan']['transactions'] if t['day']==cert['day'])
pre=dict(tx['balances']);pre[tx['clusterId']]=tx['before']
for j,cid in enumerate(cert['order']):
    assert pre[cid]+cfg['averageDailyPoints']*j*cfg['rewardDurationDays']>=cfg['basicRewardCost']
    assert cfg['averageDailyPoints']*cert['periodDays']>=cfg['basicRewardCost']
data['verification']={'pythonReplay':'passed','exactDPFirst4Cycles':dp_min,'dpMs':dp_ms,'milpLowerBoundFirst4Cycles':result.fun,'milpOptimal':bool(result.success),'milpMs':(time.perf_counter()-start)*1000,'certificate':'first uses affordable and return income >= cost','scope':'45 is globally minimal support for uninterrupted operation under these fixed sample assumptions: first-four-deadline lower bound + feasible prefix and infinite basic cycle. Premium count/first premium are heuristic, not globally optimal.'}
(OUT/'sample-report.json').write_text(json.dumps(data,ensure_ascii=False,indent=2)+'\n')
with (OUT/'first-60-days.csv').open('w') as f:
    fields=['day','clusterId','rewardId','before','cost','support','after','expiresDay','reserve','reason']
    writer=csv.DictWriter(f,fieldnames=fields,extrasaction='ignore');writer.writeheader();writer.writerows(data['report']['first60Days'])
print(json.dumps(data['verification'],indent=2))
print('Long term:',[(r['days'],r['support'],r['premium'],r['interruptions']) for r in data['report']['checkpoints']])
