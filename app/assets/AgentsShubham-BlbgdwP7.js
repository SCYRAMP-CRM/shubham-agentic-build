import{i as e}from"./rolldown-runtime-COiEfhsA.js";import{t}from"./react-B8SKf8RM.js";import{l as n,s as r}from"./hooks-VXhIiWdM.js";import{i}from"./lib-D0poHTj-.js";import{t as a}from"./jsx-runtime-DePvh3-m.js";import{n as o,t as s}from"./button-BvC365el.js";import{t as c}from"./arrow-left-BjV_GnLX.js";import{t as l}from"./use-media-query-bRNCrcsk.js";import{a as u,c as d,i as f,o as p,r as m,s as h,t as g}from"./dialog-DXP0xYtW.js";import"./util-Cn5bEZbM.js";import{t as _}from"./input-2S5gI2Ri.js";import{t as v}from"./agent-api-DIVXDD-S.js";import{S as y}from"./session-BkkeW-uR.js";import{t as ee}from"./agentic-LatdEW2P.js";import{r as b}from"./blank-pages-BMvhBBUF.js";import{W as x}from"./store-DsYtIkv5.js";import{$n as te,An as S,Ea as ne,Wa as re,er as ie}from"./index-Q5miI9Dc.js";import{t as ae,u as oe}from"./api-TQpPaAKQ.js";var C=e(t(),1),w=[{id:`human`,label:`Human`},{id:`agents`,label:`Agents`}],se=e=>w.find(t=>t.id===e)?.id??`agents`,ce=(e,t,n=null)=>{let r=e===`agents`?t:n;return r!==null&&r!==``};function le(e,t){let n=new URLSearchParams(e);return n.delete(`agent`),n.delete(`human`),n.delete(`section`),t===`agents`?n.delete(`tab`):n.set(`tab`,t),n.toString()}var ue={name:`Give the agent a name.`,chars:`A name cannot have line breaks, tabs or hidden characters.`,long:`A name can have at most 60 characters.`,same:`There is already an agent with that name.`,full:`There are 200 agents already.`},T=/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\p{Co}\p{Cn}]/u,E=/\p{Zs}+/gu,de=/\p{M}/gu,fe=e=>[...e].length;function pe(e){if(typeof e!=`string`)return{ok:!1,why:`name`};if(e.length>480)return{ok:!1,why:`long`};let t=e.normalize(`NFC`).replace(E,` `).trim();return t===``?{ok:!1,why:`name`}:T.test(t)?{ok:!1,why:`chars`}:fe(t)>60?{ok:!1,why:`long`}:{ok:!0,name:t}}var me=new RegExp(T.source,`gu`),he=/[\t\n\v\f\r\p{Zl}\p{Zp}]/gu,D=1e4;function O(e,t){if(typeof e!=`string`)return``;let n=(e.length>D?e.slice(0,D):e).normalize(`NFC`).replace(he,` `).replace(me,``).replace(E,` `).trim(),r=[...n];return r.length>t?`${r.slice(0,t-1).join(``).trimEnd()}…`:n}var k=e=>e.normalize(`NFD`).replace(de,``).toLowerCase().normalize(`NFC`);function ge(e,t){let n=pe(typeof e==`object`&&e&&!Array.isArray(e)?e.name:void 0);if(!n.ok)return n;let r=k(n.name);return t.some(e=>k(e.name)===r)?{ok:!1,why:`same`}:t.length>=200?{ok:!1,why:`full`}:{ok:!0,name:n.name}}function _e(e,t){let n=ge({name:e},t);return n.ok?null:ue[n.why]}var ve=`${v}${ee}/named-agents`,A=class extends Error{status;constructor(e,t=0){super(e),this.status=t}};async function j(e,t){let n;try{n=await fetch(ve,{method:e,cache:`no-store`,headers:e===`POST`?{"Content-Type":`application/json`}:void 0,body:e===`POST`?JSON.stringify(t??{}):void 0})}catch{throw new A(`The agents could not be reached.`)}let r=await n.json().catch(()=>null);if(!n.ok)throw new A(typeof r?.error==`string`?r.error:`The agents answered ${n.status}.`,n.status);return r}var ye=()=>j(`GET`),be=e=>j(`POST`,{name:e}),M=e(a(),1);function xe({agents:e,onAdded:t,onClose:n,returnFocus:r}){let i=(0,C.useId)(),[a,o]=(0,C.useState)(``),[c,l]=(0,C.useState)(!1),[d,v]=(0,C.useState)(null);async function y(){let n=_e(a,e);if(n)v(n);else{l(!0),v(null);try{t((await be(a)).agent)}catch(e){v(e instanceof A?e.message:`The agent could not be added.`),l(!1)}}}return(0,M.jsx)(g,{open:!0,onOpenChange:e=>!e&&!c&&n(),children:(0,M.jsxs)(m,{onCloseAutoFocus:e=>{e.preventDefault(),r()},children:[(0,M.jsxs)(p,{children:[(0,M.jsx)(h,{children:`Add Agent`}),(0,M.jsx)(f,{children:`Just a name.`})]}),(0,M.jsxs)(`form`,{className:`flex flex-col gap-4`,onSubmit:e=>{e.preventDefault(),c||y()},children:[(0,M.jsxs)(`div`,{className:`flex flex-col gap-1.5`,children:[(0,M.jsx)(`label`,{htmlFor:i,className:`text-caption text-body`,children:`Name`}),(0,M.jsx)(_,{id:i,value:a,maxLength:120,disabled:c,autoComplete:`off`,"aria-invalid":d?!0:void 0,"aria-describedby":d?`${i}-error`:void 0,onChange:e=>{o(e.target.value),v(null)}}),d&&(0,M.jsx)(`p`,{id:`${i}-error`,role:`alert`,className:`text-caption text-error`,children:d})]}),(0,M.jsxs)(u,{children:[(0,M.jsx)(s,{type:`button`,variant:`secondary`,disabled:c,onClick:n,children:`Cancel`}),(0,M.jsx)(s,{type:`submit`,disabled:c,children:`Add`})]})]})]})})}var N=`section`,Se=(e,t)=>e.find(e=>e.id===t)?.id??e[0].id;function Ce(e,t,n){let r=new URLSearchParams(t);return n===e[0].id?r.delete(N):r.set(N,n),r.toString()}var P=e=>`Sections of ${e}`,we=(e,t)=>`${e}: ${t}`,Te=[{id:`overview`,label:`Overview`},{id:`chats`,label:`Chats`},{id:`context`,label:`Context`},{id:`memory`,label:`Memory`}];function F({tabs:e,idPrefix:t,label:n,name:a}){let[s,c]=i(),l=r(),u=(0,C.useRef)(null),d=e.map(e=>e.id),f=`${t}-panel`,p=e=>`${t}-tab-${e}`,m=Se(e,s.get(N)),h=e.find(e=>e.id===m)??e[0],g=t=>c(n=>new URLSearchParams(Ce(e,n.toString(),t)),{replace:!0,state:l.state});return(0,M.jsxs)(`div`,{"data-detail-tabs":!0,className:`mt-4`,children:[(0,M.jsx)(`div`,{className:`overflow-x-auto [scrollbar-width:none]`,children:(0,M.jsx)(`div`,{ref:u,role:`tablist`,"aria-label":n,"aria-orientation":`horizontal`,onKeyDown:e=>{let t=S(d,m,e.key);t!==null&&(e.preventDefault(),g(t),u.current?.querySelector(`[data-section="${t}"]`)?.focus())},className:`flex min-w-max gap-5 border-b border-hairline`,children:e.map(e=>{let t=e.id===m;return(0,M.jsxs)(`button`,{type:`button`,role:`tab`,id:p(e.id),"data-section":e.id,"aria-selected":t,"aria-controls":f,tabIndex:t?0:-1,onClick:()=>g(e.id),className:o(`focus-inset relative inline-flex h-11 items-center text-nav pointer-fine:h-10`,t?`font-semibold text-ink`:`text-body`),children:[e.label,t&&(0,M.jsx)(`span`,{"aria-hidden":!0,className:`absolute inset-x-0 -bottom-px h-0.5 rounded-full bg-ink`})]},e.id)})})}),(0,M.jsx)(`div`,{id:f,role:`tabpanel`,"aria-labelledby":p(h.id),className:`pt-4 outline-none`,children:(0,M.jsx)(`h3`,{className:`sr-only`,children:we(a,h.label)})})]})}function Ee({name:e}){return(0,M.jsx)(F,{tabs:Te,idPrefix:`agent-sections`,label:P(e),name:e})}var I={label:`Orchestration Layer`,buttonName:`About this page`,title:`Orchestration Layer: the plan (TRIAD)`,intro:`A trace of the plan he is structuring. Design only: nothing here is built unless a line says so.`,tabs:[{id:`memory`,label:`Memory flow`,body:`WRITE PATH  (how memory gets in)
  chat turns (whoever types them: they go to the AGENT's memory only) · tool results · a person typing (Add memory)
        │
        ▼
 ① DISTILLER (LLM)    one fact per entry, with a short title and tags
                      sets an expiry date only if the fact is clearly temporary
        │
        ▼
 ② GUARD              no secrets · access rules · near-duplicate check
                      a newer fact replaces the old one: the old one is DISABLED, reason "replaced by #id"
        │
        ▼
 ③ STORE  (ONE SQLite file, the source of truth)
        entries table ... id · agent · title · text · tags · pinned · expires-at · source chat
                          status ACTIVE or DISABLED + reason (by hand · replaced · expired)
        keyword index ... FTS table
        vectors table ... entry id · model name · dimensions · the numbers (binary)
                          later: a vector extension, still inside the same file
        │
        ▼  background jobs
 ④ embed new entries · compile topic pages (.md) and the memory.md index
   re-embed if the model changes
   disable entries whose expiry date has passed (reason "expired"); nothing is disabled for age alone

READ PATH  (how memory comes out)
  chat starts  ──▶ LOAD  system prompt .md · skills .md · memory.md index · floor.md   (active entries only)
  during chat  ──▶ AGENT (LLM) ── tool call ──▶ MEMORY SERVICE   search(agent, question, filters)
                      ▲                            1 rewrite into 2–3 searches   (LLM, optional)
                      │                            2 FILTER      agent · floor · tags · dates
                      │                                          active only, unless "include disabled"
                      │                            3 CANDIDATES  keyword index + vectors table, merged, top ~100
                      │                            4 RERANK       small model, top ~10; recent, pinned and
                      │                                          often-recalled entries get a boost
                      └── short snippets + ids ◀── 5 RETURN      (a disabled hit is marked DISABLED + reason)
                  the agent opens the best few by id (memory_get), or searches again

AGENT TOOLS   memory_search (with include-disabled) · memory_get · memory_save · memory_pin
              memory_disable · memory_enable          (deleting is not an agent tool: a person only)`},{id:`agents`,label:`Agents flow`,body:`AGENT (Shubham)
│
├─ Record ............................ DB     id, name, status, created, chat count (how many chats use this agent)
│                                             no floor here: a floor belongs to a chat
│
├─ Where it is used .................. VIEW   every chat of this agent, each with its floor and state,
│                                             and the list of floors those chats sit on
│                                             not stored: built from the Chat records, so it can't drift
│                                             the chat count is the length of this list
│
├─ Loaded into context, every time one of its chats starts
│  ├─ System prompt .................. .md    one file per agent, loaded whole, you edit it, git keeps history
│  ├─ Skills ......................... .md    one folder per skill (SKILL.md), a shared library
│  │    └─ which skills this agent has  DB    (agent, skill)
│  ├─ Memory index ................... .md    GENERATED from the memory bank (active entries only), never edited by hand
│  └─ + the floor brief of that chat . .md    floor.md of the floor this chat is on (see FLOOR)
│
├─ Memory bank (was: notebook) ....... DB     ONE SQLite file, shared by ALL of the agent's chats; skills are NOT stored here
│  ├─ Entries ........................ DB     id, agent, title, text, tags, pinned, expires-at (rare), source chat, dates
│  │                                          status ACTIVE or DISABLED + reason (by hand, replaced, expired)
│  ├─ Keyword index .................. DB     FTS table
│  ├─ Vectors ........................ DB     entry id, model name, dimensions, the numbers (binary), in their own table
│  └─ Search (one function) .......... funnel: filter, candidates, rerank, LLM pick; option "include disabled"
│                                          for a human's query: that human's memory + every agent memory he may read
│
├─ Other things to remember .......... DB     ANY kind of data, no migration: records(kind, shape, data JSON, status)
│  ├─ Shapes ......................... DB     every different set of fields seen, with a count
│  └─ Promoted shapes ................ DB     a shape that repeated N times gets a typed view + indexes + checks (no data moves)
│
└─ Chats (many; each chat has exactly ONE agent)
   ├─ Chat record .................... DB     id, agent (required), floor, state, which PC, created
   └─ Transcript ..................... open   this chat's own turns only (a log file or the database)
                                            a turn = a human speaks + the agent answers; saved as ONE unit in the AGENT's memory, whoever types

FLOOR
├─ Members ........................... DB     which chats (so which agents) are on it
├─ Sharing rules ..................... DB     (floor, item, read or write)
└─ floor.md .......................... .md    shared prose, loaded into every chat on the floor

HUMAN (a person)
│
├─ Record ............................ DB     id, name, role, status, created, agents talked to (count)
│
├─ Where this person is active ....... VIEW   every agent and chat this person has taken part in, each with its floor
│                                             and the last time; built from the "said by" tag on the agents' turns
│                                             not stored: nothing is copied from the agents, so nothing can clog or drift
│                                             the count is the length of this list
│
├─ What this person told agents ...... VIEW   every turn this person said, across all agents (agent, chat, floor, date)
│                                             built from the "said by" tag; the conversations stay in the AGENTS' memory
│
├─ Access ............................ DB     what this person may use and read: floors, pages, and WHICH AGENTS' memory (read or write)
│  └─ Owner flag ..................... DB     owners see and change everything (first owner, second owner)
│
├─ Human memory (small, curated) ..... DB     ONE SQLite file; same tables as an agent's memory bank, a different owner
│  ├─ Entries ........................ DB     id, person, title, text, tags, pinned, expires-at (rare), source, dates
│  │                                          facts ABOUT the person, preferences, standing instructions,
│  │                                          what the person typed by hand (Add memory); NEVER conversations
│  │                                          status ACTIVE or DISABLED + reason (by hand, replaced, expired)
│  ├─ Keyword index .................. DB     FTS table
│  ├─ Vectors ........................ DB     entry id, model name, dimensions, the numbers (binary)
│  └─ Search (one function) .......... same funnel as the agents' (filter, candidates, rerank, LLM pick)
│
├─ Other things to remember .......... DB     ANY kind of data, no migration: records(kind, shape, data JSON, status)
│  ├─ Shapes ......................... DB     every different set of fields seen, with a count
│  └─ Promoted shapes ................ DB     a shape that repeated N times gets a typed view + indexes + checks
│
└─ Summary page (optional) ........... .md    GENERATED from the human memory, for the person to read on their Memory page;
                                              never edited by hand, not loaded into any chat

SEARCH FOR A HUMAN'S QUERY  (the asker is a person)
  scope = the person's own memory + every agent's memory the person may read
  stage 1 (filter) applies the access rules; then candidates, rerank and the LLM pick, as before
  every hit says whose memory it came from (agent, chat, said by)`},{id:`planner`,label:`Planner`,body:`TWO DATABASES  (every fact has ONE home)
  CRM DB ........ people, clients, projects, goals, leads, SOPs, finance              (the CRM owns it)
  APP DB ........ agents · chats · floors · humans · memory banks · records ·
                  plans · measurements · event log · graph · registry                (this app owns it)
        │  every change becomes an EVENT
        │    APP DB: written in the SAME transaction as the change (outbox), so none is ever missed
        │    CRM DB: through the CRM connector (how the CRM reports changes: not checked yet)
        ▼
CONNECTORS ...... the ONLY way data enters the graph
        ▼
EVENT LOG ....... append-only spine; the graph and every summary can be rebuilt from it
        ▼
GRAPH (a projection) ... nodes · edges · freshness · ACCESS labels · DOMAIN labels (1cal product, operations, finance)
   + NODE SUMMARIES .... one short compiled card per goal / project / agent, refreshed by its own events
        ▼
QUERY API ....... filtered by access AND by scope
        ▲                      ▲                          ▲
PLANNER (agent)        SUB-PLANNERS (agents)        GENERATIVE UI
                       each has a SCOPE: saved graph filter + capability subset + own prompt
                       ("1cal product", "operations", "finance"); they follow the graph because the
                       scope is a live query, not a copy; out-of-scope is refused by the doors
        │  acts FOR a human: effective access = human ∩ agent grant ∩ scope
        ▼
COMMAND GATEWAY . capability check → validate → preview or confirm by risk → audit
        ▼
ADAPTERS ........ write the source → event → graph (the loop closes)

FORECAST ENGINE . goals + plan items + dependencies + progress events + measurements + capacity
                  → per goal: likely finish range (P50 / P80), the critical path, the GAP (work nobody
                    has planned), what to do next; every forecast is stored and later compared with reality

ONE REGISTRY .... entity types · event types · capabilities · UI components
                  a feature registers or changes → event "capability.changed" → the planners' tools and
                  UI catalog are REGENERATED from the registry: they update themselves`}]},De=I.tabs.map(e=>e.id);function Oe(){let e=(0,C.useId)(),t=(0,C.useRef)(null),[n,r]=(0,C.useState)(I.tabs[0].id),i=I.tabs.find(e=>e.id===n)??I.tabs[0],a=t=>`${e}-tab-${t}`;return(0,M.jsxs)(M.Fragment,{children:[(0,M.jsx)(`div`,{ref:t,role:`tablist`,"aria-label":I.title,"aria-orientation":`horizontal`,onKeyDown:e=>{let n=S(De,i.id,e.key);n!==null&&(e.preventDefault(),r(n),t.current?.querySelector(`[data-info-tab="${n}"]`)?.focus())},className:`mx-4 flex gap-5 border-b border-hairline sm:mx-6`,children:I.tabs.map(t=>{let n=t.id===i.id;return(0,M.jsxs)(`button`,{type:`button`,role:`tab`,id:a(t.id),"data-info-tab":t.id,"aria-selected":n,"aria-controls":`${e}-panel`,tabIndex:n?0:-1,onClick:()=>r(t.id),className:o(`focus-inset relative inline-flex h-11 items-center text-nav pointer-fine:h-10`,n?`font-semibold text-ink`:`text-body`),children:[t.label,n&&(0,M.jsx)(`span`,{"aria-hidden":!0,className:`absolute inset-x-0 -bottom-px h-0.5 rounded-full bg-ink`})]},t.id)})}),(0,M.jsx)(`div`,{id:`${e}-panel`,role:`tabpanel`,"aria-labelledby":a(i.id),tabIndex:0,"data-info-panel":i.id,className:`focus-inset m-4 min-h-0 flex-1 overflow-auto rounded-lg border border-hairline bg-surface-card sm:mx-6 sm:mb-6`,children:(0,M.jsx)(`pre`,{className:`m-0 w-max min-w-full p-4 font-mono text-code-sm whitespace-pre text-ink`,children:i.body})})]})}function ke(){return(0,M.jsxs)(`div`,{"data-info-row":!0,className:`mb-3 flex items-center justify-between gap-3`,children:[(0,M.jsx)(`p`,{className:`min-w-0 text-title-md text-ink [overflow-wrap:anywhere]`,children:I.label}),(0,M.jsxs)(g,{children:[(0,M.jsx)(d,{asChild:!0,children:(0,M.jsx)(s,{variant:`ghost`,size:`icon`,className:`size-10 pointer-coarse:size-11`,"aria-label":I.buttonName,"aria-haspopup":`dialog`,title:I.buttonName,children:(0,M.jsx)(re,{"aria-hidden":!0,className:`size-5`})})}),(0,M.jsxs)(m,{className:`inset-0 m-0 flex h-auto w-auto max-w-none flex-col gap-0 rounded-none border-0 p-0 max-sm:pt-[env(safe-area-inset-top)] max-sm:pb-[env(safe-area-inset-bottom)] sm:m-auto sm:h-[min(46rem,calc(100dvh-2rem))] sm:w-[calc(100%-2rem)] sm:max-w-6xl sm:rounded-xl sm:border`,children:[(0,M.jsxs)(p,{className:`px-4 pt-4 pr-14 sm:px-6 sm:pt-6`,children:[(0,M.jsx)(h,{children:I.title}),(0,M.jsx)(f,{children:I.intro})]}),(0,M.jsx)(`div`,{className:`mt-3 flex min-h-0 flex-1 flex-col`,children:(0,M.jsx)(Oe,{})})]})]})]})}var Ae=[{id:`overview`,label:`Overview`},{id:`activity`,label:`Activity`},{id:`crm`,label:`CRM`},{id:`subscription`,label:`Subscription`},{id:`access`,label:`Access`},{id:`memory`,label:`Memory`}],je=`human`,L=e=>new URLSearchParams({tab:`human`,[je]:e}).toString(),Me=`tab=human`,Ne=e=>O(e.fullName,60)||O(e.username,60)||`Unnamed`;function Pe(e,t){let n=new Set,r=[];for(let t of e){if(typeof t!=`object`||!t)continue;let e=t;if(typeof e.userId!=`string`||e.userId.trim()===``)continue;let i=e.userId.toLowerCase();n.has(i)||(n.add(i),r.push({id:e.userId,name:Ne({fullName:e.fullName??``,username:e.username??``})}))}let i=t===null?-1:r.findIndex(e=>e.id.toLowerCase()===t.toLowerCase());return i>0?[r[i],...r.slice(0,i),...r.slice(i+1)]:r}function R(e,t){return e===`signin`?`The CRM is not signed in here, so its people cannot be listed. Sign in from the CRM page, then come back.`:e===`refused`?`The CRM did not allow this list.`:O(t,200)||`The people could not be read from the CRM.`}var Fe=(e,t)=>e===0||t<e||t-e>=3e4,z={status:`loading`,members:[],error:null},B=z,V=new Set,H=()=>V.forEach(e=>e()),U=e=>{B={...B,...e},H()},W=0,G=0;x(()=>{W++,G=0,B=z,H()});var K=0;async function q(){let e=++K,t=W;G=Date.now();try{let n=await oe();e===K&&t===W&&U({status:`ready`,members:n,error:null})}catch(n){if(e!==K||t!==W)return;n instanceof ae&&n.kind===`signin`?U({status:`signin`,members:[],error:R(`signin`,null)}):n instanceof ae&&n.status===403?U({status:`refused`,members:[],error:R(`refused`,null)}):U({status:`failed`,error:R(`other`,n instanceof Error?n.message:null)})}}function Ie(){return(0,C.useEffect)(()=>{q();let e=()=>document.visibilityState===`visible`&&Fe(G,Date.now())&&void q();return document.addEventListener(`visibilitychange`,e),()=>document.removeEventListener(`visibilitychange`,e)},[]),(0,C.useSyncExternalStore)(e=>(V.add(e),()=>void V.delete(e)),()=>B)}function Le(){let{status:e,members:t,error:a}=Ie(),u=y(),d=(0,C.useMemo)(()=>Pe(t,u?.id??null),[t,u?.id]),[f]=i(),p=n(),m=r(),h=l(`(min-width: 1024px)`),g=d.find(e=>e.id===f.get(`human`))??null,_=e=>{h?p({search:`?${L(e)}`},{replace:!0}):p({search:`?${L(e)}`},{state:{fromList:!0}})};return(0,M.jsxs)(`div`,{className:`grid gap-6 lg:grid-cols-[minmax(260px,320px)_minmax(0,1fr)] lg:items-start`,children:[(0,M.jsxs)(`section`,{"aria-label":`Humans`,className:o(`flex min-w-0 flex-col gap-4`,g&&`max-lg:hidden`),children:[(0,M.jsxs)(`h1`,{className:`sr-only`,children:[b.label,`: Human`]}),(0,M.jsx)(`h2`,{className:`min-w-0 text-title-lg text-ink [overflow-wrap:anywhere]`,children:`Humans`}),e===`loading`&&(0,M.jsx)(`p`,{role:`status`,className:`text-body-sm text-body`,children:`Loading the humans…`}),(e===`signin`||e===`refused`)&&(0,M.jsx)(`p`,{role:`status`,className:`text-body-sm text-body`,children:a}),e===`failed`&&(0,M.jsxs)(`p`,{role:`status`,className:`rounded-md bg-warning-soft px-3 py-2 text-caption text-body-strong [overflow-wrap:anywhere]`,children:[a,d.length>0?` Showing what was read last.`:``]}),e===`ready`&&d.length===0&&(0,M.jsx)(`p`,{role:`status`,className:`text-body-sm text-body`,children:`No humans`}),d.length>0&&(0,M.jsx)(`ul`,{"aria-label":`Humans`,className:`flex flex-col gap-1`,children:d.map(e=>{let t=e.id===g?.id;return(0,M.jsx)(`li`,{children:(0,M.jsx)(`button`,{type:`button`,"aria-current":t?`true`:void 0,onClick:()=>_(e.id),className:o(`state-layer relative flex min-h-11 w-full items-center rounded-md px-3 py-2 text-left text-body-sm font-medium text-ink [overflow-wrap:anywhere]`,t&&`bg-surface-strong ring-1 ring-primary/50 ring-inset before:absolute before:inset-y-1.5 before:left-0 before:w-[3px] before:rounded-full before:bg-primary`),children:e.name})},e.id)})})]}),(0,M.jsxs)(`section`,{"aria-label":`Human`,className:o(`min-w-0`,!g&&`max-lg:hidden`),children:[(0,M.jsxs)(`div`,{className:`flex items-center gap-2`,children:[g&&(0,M.jsx)(s,{variant:`ghost`,size:`icon`,className:`shrink-0 lg:hidden`,"aria-label":`Back to the humans`,onClick:()=>{m.state?.fromList?p(-1):p({search:`?${Me}`},{replace:!0})},children:(0,M.jsx)(c,{})}),(0,M.jsx)(`h2`,{className:o(g?`min-w-0 text-title-lg text-ink [overflow-wrap:anywhere] lg:sr-only`:`sr-only`),children:g?g.name:`Human`})]}),g&&(0,M.jsx)(F,{tabs:Ae,idPrefix:`human-sections`,label:P(g.name),name:g.name})]})]})}var Re={status:`loading`,agents:[],error:null},J=Re,Y=new Set,ze=()=>Y.forEach(e=>e()),X=e=>{J={...J,...e},ze()},Z=0;x(()=>{Z++,J=Re,ze()});var Q=0;async function Be(){let e=++Q,t=Z;try{let n=await ye();e===Q&&t===Z&&X({status:`ready`,agents:n.agents,error:null})}catch(n){if(e!==Q||t!==Z)return;n instanceof A&&(n.status===401||n.status===403)?X({status:`owner`,agents:[],error:n.message}):X({status:`failed`,error:n instanceof A?n.message:`The agents could not be read.`})}}function Ve(e){J.agents.some(t=>t.id===e.id)||X({status:`ready`,agents:[...J.agents,e],error:null})}function He(){return(0,C.useEffect)(()=>{Be();let e=()=>document.visibilityState===`visible`&&void Be();return document.addEventListener(`visibilitychange`,e),()=>document.removeEventListener(`visibilitychange`,e)},[]),(0,C.useSyncExternalStore)(e=>(Y.add(e),()=>void Y.delete(e)),()=>J)}function Ue(){let{status:e,agents:t,error:a}=He(),[u]=i(),d=n(),f=r(),p=l(`(min-width: 1024px)`),[m,h]=(0,C.useState)(!1),g=(0,C.useRef)(null),_=t.find(e=>e.id===u.get(`agent`))??null,v=e=>{p?d({search:`?agent=${encodeURIComponent(e)}`},{replace:!0}):d({search:`?agent=${encodeURIComponent(e)}`},{state:{fromList:!0}})};return(0,M.jsxs)(M.Fragment,{children:[(0,M.jsxs)(`div`,{className:`grid gap-6 lg:grid-cols-[minmax(260px,320px)_minmax(0,1fr)] lg:items-start`,children:[(0,M.jsxs)(`section`,{"aria-label":`Agents`,className:o(`flex min-w-0 flex-col gap-4`,_&&`max-lg:hidden`),children:[(0,M.jsxs)(`div`,{className:`flex items-center justify-between gap-3`,children:[(0,M.jsx)(`h1`,{className:`min-w-0 text-title-lg text-ink [overflow-wrap:anywhere]`,children:b.label}),(0,M.jsxs)(s,{ref:g,disabled:e===`owner`,onClick:()=>h(!0),children:[(0,M.jsx)(ne,{"aria-hidden":!0}),`Add Agent`]})]}),e===`loading`&&(0,M.jsx)(`p`,{role:`status`,className:`text-body-sm text-body`,children:`Loading the agents…`}),e===`owner`&&(0,M.jsx)(`p`,{role:`status`,className:`text-body-sm text-body`,children:a??`The agents list is for the owners of this app.`}),e===`failed`&&(0,M.jsxs)(`p`,{role:`status`,className:`rounded-md bg-warning-soft px-3 py-2 text-caption text-body-strong`,children:[a??`The agents could not be read.`,t.length>0?` Showing what was read last.`:``]}),e===`ready`&&t.length===0&&(0,M.jsx)(`p`,{role:`status`,className:`text-body-sm text-body`,children:`No agents yet`}),t.length>0&&(0,M.jsx)(`ul`,{"aria-label":`Agents`,className:`flex flex-col gap-1`,children:t.map(e=>{let t=e.id===_?.id;return(0,M.jsx)(`li`,{children:(0,M.jsx)(`button`,{type:`button`,"aria-current":t?`true`:void 0,onClick:()=>v(e.id),className:o(`state-layer relative flex min-h-11 w-full items-center rounded-md px-3 py-2 text-left text-body-sm font-medium text-ink [overflow-wrap:anywhere]`,t&&`bg-surface-strong ring-1 ring-primary/50 ring-inset before:absolute before:inset-y-1.5 before:left-0 before:w-[3px] before:rounded-full before:bg-primary`),children:e.name})},e.id)})})]}),(0,M.jsxs)(`section`,{"aria-label":`Agent`,className:o(`min-w-0`,!_&&`max-lg:hidden`),children:[(0,M.jsxs)(`div`,{className:`flex items-center gap-2`,children:[_&&(0,M.jsx)(s,{variant:`ghost`,size:`icon`,className:`shrink-0 lg:hidden`,"aria-label":`Back to the agents`,onClick:()=>{f.state?.fromList?d(-1):d({search:``},{replace:!0})},children:(0,M.jsx)(c,{})}),(0,M.jsx)(`h2`,{className:o(_?`min-w-0 text-title-lg text-ink [overflow-wrap:anywhere] lg:sr-only`:`sr-only`),children:_?_.name:`Agent`})]}),_&&(0,M.jsx)(Ee,{name:_.name})]})]}),m&&(0,M.jsx)(xe,{agents:t,returnFocus:()=>g.current?.focus(),onClose:()=>h(!1),onAdded:e=>{Ve(e),h(!1),p&&v(e.id)}})]})}var We=`agents-shubham-panel`,$=e=>`agents-shubham-tab-${e}`,Ge=w.map(e=>e.id);function Ke(){let[e,t]=i(),n=(0,C.useRef)(null),r=se(e.get(`tab`)),a=ce(r,e.get(`agent`),e.get(`human`)),s=e=>t(t=>new URLSearchParams(le(t.toString(),e)),{replace:!0});return(0,M.jsx)(ie,{title:b.label,children:(0,M.jsxs)(te,{className:`pt-6 pb-16 sm:pt-8`,children:[(0,M.jsx)(ke,{}),(0,M.jsx)(`div`,{className:o(a&&`max-lg:hidden`),children:(0,M.jsx)(`div`,{ref:n,role:`tablist`,"aria-label":b.label,"aria-orientation":`horizontal`,onKeyDown:e=>{let t=S(Ge,r,e.key);t!==null&&(e.preventDefault(),s(t),n.current?.querySelector(`[data-tab="${t}"]`)?.focus())},className:`flex gap-5 border-b border-hairline`,children:w.map(e=>{let t=e.id===r;return(0,M.jsxs)(`button`,{type:`button`,role:`tab`,id:$(e.id),"data-tab":e.id,"aria-selected":t,"aria-controls":We,tabIndex:t?0:-1,onClick:()=>s(e.id),className:o(`focus-inset relative inline-flex h-11 items-center text-nav pointer-fine:h-10`,t?`font-semibold text-ink`:`text-body`),children:[e.label,t&&(0,M.jsx)(`span`,{"aria-hidden":!0,className:`absolute inset-x-0 -bottom-px h-0.5 rounded-full bg-ink`})]},e.id)})})}),(0,M.jsx)(`div`,{id:We,role:`tabpanel`,"aria-labelledby":$(r),className:o(`pt-6 outline-none`,a&&`max-lg:pt-0`),children:r===`agents`?(0,M.jsx)(Ue,{}):(0,M.jsx)(Le,{})})]})})}export{Ke as default};