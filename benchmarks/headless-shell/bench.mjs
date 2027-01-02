import { spawn } from 'node:child_process'; import fs from 'node:fs';
const S='/home/ubuntu/audit/suites/', B='/home/ubuntu/repos/bloodwright/';
const chrome=fs.globSync('/opt/.devin/chrome/chrome/linux-*/chrome-linux64/chrome')[0], shell='/home/ubuntu/audit/chrome-headless-shell-linux64/chrome-headless-shell';
const suites={todomvc:['playwright/examples/todomvc','playwright.audit.config.mjs'],json:['mermaid','e2e/dom/playwright.audit.config.ts','e2e/dom/json-fold.spec.ts'],dom:['mermaid','e2e/dom/playwright.audit.config.ts'],astro:['astro/packages/integrations/alpinejs','playwright.audit.config.mjs'],hash:['kit/packages/kit/test/apps/hash-based-routing','playwright.audit.config.js'],node:['kit/packages/adapter-node/test/apps/basic','playwright.audit.config.js']};
const arms={stock:[B+'packages/bloodwright/node_modules/playwright/cli.js',chrome,[]],stockshell:[B+'packages/bloodwright/node_modules/playwright/cli.js',shell,[]],bw:[B+'packages/bloodwright/cli.js',chrome,['--durations','--executable-path',chrome]],bwshell:[B+'packages/bloodwright/cli.js',shell,['--durations','--executable-path',shell]],shared:[B+'packages/bloodwright/cli.js',chrome,['--durations','--executable-path',chrome,'--share-browser']]};
arms.gcss=['/home/ubuntu/audit/bwx/packages/bloodwright/cli.js',shell,[...arms.bwshell[2],'--share-browser'],{BWX_GC:'1'}];
for(const [k,e] of Object.entries({norec:{BWX_NORECYCLE:'1'},gc:{BWX_GC:'1'},ev4:{BWX_EVERY:'4'}})){arms[k]=['/home/ubuntu/audit/bwx/packages/bloodwright/cli.js',chrome,arms.bw[2],e];arms[k+'shared']=['/home/ubuntu/audit/bwx/packages/bloodwright/cli.js',chrome,arms.shared[2],e];arms[k+'shell']=['/home/ubuntu/audit/bwx/packages/bloodwright/cli.js',shell,arms.bwshell[2],e]}
const http=await import('node:http');const srv=http.createServer((q,r)=>{let p=S+'todomvc-mirror'+new URL(q.url,'http://a').pathname.replace(/\/$/,'/index.html');p=p.replace('//','/');if(!fs.existsSync(p)){r.writeHead(404).end();return}r.setHeader('content-type',{html:'text/html',css:'text/css',js:'text/javascript'}[p.split('.').pop()]);fs.createReadStream(p).pipe(r)}).listen(4173,'127.0.0.1');

const [,,mode,su,ar,N]=process.argv;
const SELF=process.pid;
function sample(root){const kids=new Map(),info=new Map();for(const p of fs.readdirSync('/proc')){if(!/^\d+$/.test(p))continue;try{const st=fs.readFileSync(`/proc/${p}/stat`,'utf8');const pp=+st.slice(st.lastIndexOf(')')+2).split(' ')[1];(kids.get(pp)??kids.set(pp,[]).get(pp)).push(+p)}catch{}}
const out={browserProc:0,renderer:0,gpu:0,utility:0,zygote:0,worker:0,runner:0,app:0,total:0,chromes:0};const q=[root];while(q.length){const p=q.pop();q.push(...(kids.get(p)??[]));try{const cmd=fs.readFileSync(`/proc/${p}/cmdline`,'utf8').replaceAll('\0',' ');const m=fs.readFileSync(`/proc/${p}/smaps_rollup`,'utf8');const pss=+m.match(/^Pss:\s+(\d+)/m)[1]/1024;
let k;const isC=/^\S*(chrome|chrome-headless-shell|chrome_crashpad_handler)( |$)/.test(cmd);if(isC){const t=cmd.match(/--type=(\S+)/)?.[1];k=t==='renderer'?'renderer':t==='gpu-process'?'gpu':t==='utility'?'utility':t==='zygote'||/crashpad/.test(cmd)?'zygote':'browserProc';if(k==='browserProc')out.chromes++}
else if(p===root)k='runner';else if(/workerProcessEntry|bloodwright-test-worker/.test(cmd))k='worker';else k='app';out[k]+=pss;out.total+=pss}catch{}}return out}
async function run(s,a,mode,i){const d=`/home/ubuntu/audit/out/tr-${s}-${a}-${i}`;if(mode==='trace'){fs.rmSync(d,{recursive:true,force:true});fs.mkdirSync(d,{recursive:true})}
const [cwd,cfg,spec]=suites[s],[cli,br,fl]=arms[a];const t0=performance.now();
const c=spawn('taskset',['-c','0-3',process.execPath,cli,'test','-c',cfg,...(spec?[spec]:[]),'--workers','2',...fl],{cwd:S+cwd,detached:true,stdio:['ignore','pipe','pipe'],env:{...process.env,CI:'',CHROME_PATH:br,NODE_NO_WARNINGS:'1',FORCE_COLOR:'0',...(process.env.COV?{NODE_V8_COVERAGE:process.env.COV}:{}),...arms[a][3],...(mode==='trace'?{CDP_TRACE_DIR:d,NODE_OPTIONS:'--require /home/ubuntu/audit/cdp-trace-hook.cjs'}:{})}});
let o='',done=false,peak={total:0},maxes={};c.stdout.on('data',x=>o+=x);c.stderr.on('data',x=>o+=x);const k=setTimeout(()=>process.kill(-c.pid,'SIGKILL'),120000);
const closed=new Promise(r=>c.once('close',x=>{done=true;r(x)}));
if(mode==='mem')while(!done){const m=sample(c.pid);if(m.total>peak.total)peak=m;for(const x in m)maxes[x]=Math.max(maxes[x]??0,m[x]);await new Promise(r=>setTimeout(r,50))}
const code=await closed;const ms=performance.now()-t0;clearTimeout(k);try{process.kill(-c.pid,'SIGKILL')}catch{}
const r={s,a,mode,i,code,ms,passed:+(o.match(/(\d+) passed/)?.[1]??0),...(mode==='mem'?{peak,maxes}:{})};if(code)r.log=o.slice(-6000);fs.appendFileSync('/home/ubuntu/audit/out/runs.jsonl',JSON.stringify(r)+'\n');}
const AR=ar.split(',');for(const s of su.split(','))for(let i=0;i<=+N;i++)for(let j=0;j<AR.length;j++)await run(s,AR[(i+j)%AR.length],mode,i);
srv.close();
