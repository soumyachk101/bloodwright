import json,collections,os,re
j=json.load(open('pw.json')); pw={}
def walk(s,f):
    for x in s.get('suites',[]): walk(x,f)
    for sp in s.get('specs',[]):
        t=sp['tests'][0]; pw[(f,sp['title'])]=t['status'] if t['status']!='skipped' and t['results'] and t['results'][0]['status']!='skipped' else 'skipped'
for s in j['suites']: walk(s,os.path.basename(s['file']).replace('.spec.mjs',''))
b={}
for l in open('results-dfdecc9.ndjson'):
    d=json.loads(l); k=(d['f'],d['t'])
    if d['s']!='start' or k not in b: b[k]=d
print('stock',collections.Counter(pw.values()),len(pw))
base=[k for k,v in pw.items() if v=='expected']; r=collections.Counter(); e=collections.Counter(); nr=collections.Counter()
for k in base:
    d=b.get(k); s=d['s'] if d else 'not run'; r[s]+=1
    if s=='not run': nr[k[0]]+=1
    if s=='fail': e[re.sub(r'\s+',' ',re.sub(r"^(Error|TypeError): ",'',d['e']))[:48]]+=1
print('on bw',len(base),r); print(nr.most_common(25))
for x in e.most_common(30): print(x)
