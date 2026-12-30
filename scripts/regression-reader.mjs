// Node 26 native type stripping. All browser storage and network calls are isolated.
import assert from 'node:assert/strict'
import { createAccount, clearAccount, loadAuth, restoreAccount } from '../src/modules/present/lib/auth.ts'
import { syncFollows, loadFollows, toggleFollowedStory, cancelFollowSync } from '../src/modules/present/lib/follows.ts'
import { loadCachedWatchlists, createWatchlist, cancelWatchlistSync, syncWatchlistsFromServer } from '../src/modules/present/lib/watchlists.ts'
import { fetchTimelineSnapshot, timelineMarkdown } from '../src/modules/present/lib/timelineExport.ts'
import { readStoriesOverviewSeed, writeStoriesOverviewSeed } from '../src/modules/present/lib/storiesOverview.ts'
import { putAccount, handleAccount } from '../server/modules/present/accounts-api.mjs'
import { DatabaseSync } from 'node:sqlite'

const db = new DatabaseSync(':memory:')
const stored = new Map()
globalThis.window = new EventTarget()
Object.defineProperty(globalThis,'localStorage',{value:{
  getItem:k=>stored.get(k) ?? null, setItem:(k,v)=>stored.set(k,v), removeItem:k=>stored.delete(k),
}})
let writes = 0
globalThis.fetch = async (url, init={}) => {
  assert.equal(url,'/api/account')
  if (init.method === 'PUT') writes++
  return handleAccount({method:init.method ?? 'GET',headers:init.headers},{},new URL(url,'https://fixture.invalid'),{
    db, readBody:async()=>JSON.parse(init.body), send:(_,status,data)=>Response.json(data,{status}),
  })
}
const a = await createAccount()
assert.ok(!JSON.stringify([...stored]).includes(a.credential))
putAccount(db,{account:a.credential,follows:['remote']})
clearAccount()
await assert.rejects(restoreAccount('bl1_notarealcredential000'))
assert.equal(loadAuth(),null)
await restoreAccount(a.credential)
assert.equal(loadAuth().hash,a.record.hash)
await syncFollows()
assert.deepEqual(loadFollows(),['remote'])
assert.equal(writes,1)
toggleFollowedStory('local')
await syncFollows()
cancelFollowSync()
assert.deepEqual(loadFollows(),['remote','local'])
createWatchlist('A')
const b = await createAccount()
assert.deepEqual(loadFollows(),[])
assert.deepEqual(loadCachedWatchlists(),[])
const requests = []
globalThis.fetch = async (url,init) => {
  requests.push([url,init.headers['x-bl-account'],init.method])
  return Response.json({lists:[]})
}
await syncWatchlistsFromServer()
cancelWatchlistSync()
assert.deepEqual(requests,[['/api/watchlists',b.record.hash,undefined]])
db.close()
const root = { setAttribute:(k,v)=>stored.set(k,v), getAttribute:k=>stored.get(k) }
globalThis.document = { getElementById:()=>root }
const seed = {generatedAt:'2026-12-24',window:{},totals:{},stories:[]}
writeStoriesOverviewSeed(seed)
assert.deepEqual(readStoriesOverviewSeed(),seed)
assert.equal(readStoriesOverviewSeed('week','commodity'),null)
assert.equal(readStoriesOverviewSeed('recent','all'),null)
writeStoriesOverviewSeed(seed,'recent','macro')
assert.equal(readStoriesOverviewSeed(),null)
assert.deepEqual(readStoriesOverviewSeed('recent','macro'),seed)
const events = Array.from({length:301},(_,i)=>({id:'e'+i,date:'2026-12-24',title:'item'+i,summary:'details',sourceIds:[]}))
events[0].correction='Correction'
events[0].sources=[{id:'paper',name:'Source',url:'https://fixture.invalid/article'}]
const payload={id:'test',events,eventTotal:301,eventRevision:'r1'}
globalThis.fetch=async()=>Response.json(payload)
const snapshot=await fetchTimelineSnapshot('test')
const md=timelineMarkdown({title:'fixture',tags:[]},snapshot.events,snapshot.revision,String,String)
assert.equal(md.match(/^## /gm).length,301)
assert.match(md,/Correction/)
assert.ok(md.includes('https://fixture.invalid/article'))
payload.eventTotal=302
await assert.rejects(fetchTimelineSnapshot('test'))
console.log('PASS reader credentials, follows, watchlist ownership, overview, complete export and article links')
