import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ChannelType } from "discord.js";
import { config } from "../src/core/config.js";
import type { Application } from "../src/features/applications.js";

const directory = await mkdtemp(path.join(tmpdir(), "rd-applications-"));
const prior = process.env.REIMAGINED_DATA_DIR;
process.env.REIMAGINED_DATA_DIR = directory;
const app = await import("../src/features/applications.js");
if (prior === undefined) delete process.env.REIMAGINED_DATA_DIR;
else process.env.REIMAGINED_DATA_DIR = prior;
after(() => rm(directory, { recursive: true, force: true }));
const staff = "100000000000000001", employee = "100000000000000002", designer = "100000000000000003", packer = "100000000000000004";
const serialize = (value: unknown) => JSON.stringify(value);
const ledger = async () => (JSON.parse(await readFile(path.join(directory,"applications.json"),"utf8")) as { applications: Record<string, Application> }).applications;
const saved = async (user: string) => Object.values(await ledger()).find(a => a.userId === user)!;
let counter = 100;
const deliveries: { target: string; id: string; payload: unknown }[] = [];
const granted = new Map<string,string[]>();
const send = async (target: string, payload: unknown) => {
  const id = String(++counter);
  deliveries.push({target,id,payload});
  return {id};
};
const everyone = {};
const bot = {permissions:{has:()=>true}};
const allRoles = [...config.applications.employeeRoles, ...config.applications.designerRoles, ...config.applications.packerRoles, ...Object.values(config.applications.designerFieldRoles).flat(), ...Object.values(config.applications.packerFieldRoles).flat()];
const guild = {id:config.guildId, roles:{everyone,cache:new Map(allRoles.map(id=>[id,{editable:true,managed:false}])),fetch:async()=>{}},members:{me:bot,fetchMe:async()=>bot,fetch:async (id:string)=>({id,displayName:"Designer",guild:{id:config.guildId},user:{bot:false},roles:{add:async (roles:string[])=>{granted.set(id,roles);}}})}};
const user = (id: string) => ({id,send: (p:unknown)=>send(id,p)});
const createdPortfolios: {name:string; appliedTags:string[]}[] = [];
const forum = {id:config.channels.portfolios,type:ChannelType.GuildForum,guildId:config.guildId,guild,availableTags:Object.values(config.portfolios.tags).map(id=>({id})),permissionsFor:()=>({has:()=>true}),threads:{create:async(p:{name:string;appliedTags:string[]})=>{createdPortfolios.push(p);return {id:"100000000000000009"};}}};
const client = {users:{fetch:async (id:string)=>user(id)},guilds:{fetch:async()=>guild},channels:{fetch:async (id:string)=>id===config.channels.portfolios?forum:({id,type:ChannelType.GuildText,guildId:config.guildId,guild,permissionsFor:(subject:unknown)=>({has:()=>subject!==everyone}),send:(p:unknown)=>send(id,p),messages:{fetch:async (messageId:string)=>({edit:async (p:unknown)=>{deliveries.push({target:id,id:messageId,payload:p});}})}})}};
type ClickOptions = {dm?:boolean;modal?:boolean;roles?:string[];channel?:string;messageId?:string;values?:Record<string,string>;fields?:string[];uploads?:unknown[]};
async function click(id:string, customId:string, options:ClickOptions={}) {
  let response:unknown;
  const respond=async(p:unknown)=>{response=p;};
  await app.handleApplicationInteraction({customId,user:user(id),client,inGuild:()=>!options.dm,guildId:options.dm?null:config.guildId,channelId:options.channel,message:{id:options.messageId},member:{roles:options.roles??[]},isButton:()=>!options.modal,isModalSubmit:()=>!!options.modal,reply:respond,deferReply:async()=>{},editReply:respond,showModal:respond,fields:{getTextInputValue:(key:string)=>options.values?.[key]??"",getStringSelectValues:()=>options.fields??[],getUploadedFiles:()=>options.uploads?new Map(options.uploads.map((file,index)=>[String(index),file])):undefined}} as never);
  return serialize(response);
}
async function answer(id:string, content:string, promptId?:string) {
  let reply="";
  await app.handleApplicationMessage({author:{id,bot:false},guildId:null,channel:{type:ChannelType.DM},content,client,reference:promptId?{messageId:promptId}:undefined,reply:async(p:string)=>{reply=p;}} as never);
  return reply;
}
const reviewOptions=(a:Application,extra:ClickOptions={}):ClickOptions=>({roles:[config.roles.executivesBoard],channel:a.reviewChannelId,messageId:a.logMessageId,...extra});

test("careers and application modals serialize with local branding, required field selectors and file uploads",()=>{
  const careers=serialize(app.careersPayload().components); assert.match(careers,/Employee Application/); assert.match(careers,/Designer Application/); assert.match(careers,/attachment:\/\/RD_Application.webp/); assert.match(careers,/attachment:\/\/RD_Footer.webp/);
  const designerForm=app.designerModal().toJSON(); assert.equal(designerForm.components.length,5); assert.match(serialize(designerForm),/Graphics/); assert.match(serialize(designerForm),/Portfolio Files/);
  const packerForm=app.packerModal().toJSON(); assert.match(serialize(packerForm),/Branding/); assert.doesNotMatch(serialize(packerForm),/Assets/); assert.match(serialize(packerForm),/Example of Package Showcase/);
  assert.match(serialize(app.packerPanelPayload().components),/Become a Packer/);
  assert.equal(config.channels.designerApplicationLogs,"1586967192736501881");
  assert.equal(config.channels.packerApplicationLogs,"1586978927338065940");
});

test("employee DM application saves six answers, rejects typed acknowledgment, and grants exact roles on executive approval",async()=>{
  assert.match(await click(employee,"rd:apply:employee"),/Check your DMs/);
  let a=await saved(employee); assert.equal(a.status,"offered");
  assert.match(serialize(deliveries.at(-1)?.payload),/Start Application/);
  await click(employee,`rd:apply:start:${a.id}`,{dm:true});
  for(const [index,value] of ["I want to help the community.","I am reliable.","Example Community, 500 members, moderator.","18"].entries()) {
    a=await saved(employee); assert.equal(a.answers.length,index); assert.equal(a.status,"answering");
    assert.equal(await answer(employee,value,a.promptId),"");
  }
  a=await saved(employee); assert.equal(a.answers.length,4);
  assert.match(serialize(app.employeeQuestionPayload(a).components),/Cancel Application/);
  assert.match(await answer(employee,"Yes"),/select Yes or No/);
  await click(employee,`rd:apply:answer:${a.id}:4:yes`,{dm:true,messageId:a.promptId});
  a=await saved(employee); assert.equal(a.answers[4]?.answer,"Yes");
  await answer(employee,"I prioritize tasks and ask for help.",a.promptId);
  a=await saved(employee); assert.equal(a.status,"submitted"); assert.equal(a.answers.length,6); assert.equal(a.reviewChannelId,config.channels.employeeApplicationLogs);
  const log=deliveries.find(x=>x.id===a.logMessageId)!; assert.match(serialize(log.payload),/Approve/); assert.match(serialize(log.payload),/Decline/); assert.match(serialize(log.payload),/500 members/);
  assert.match(await click(staff,`rd:apply:approve:${a.id}`,reviewOptions(a,{roles:[config.roles.manager]})),/Only authorized/); assert.equal(granted.size,0);
  await click(staff,`rd:apply:approve:${a.id}`,reviewOptions(a));
  a=await saved(employee); assert.equal(a.status,"approved"); assert.deepEqual(granted.get(employee),config.applications.employeeRoles); assert.equal(a.notificationSent,true); assert.match(serialize(deliveries.at(-1)?.payload),/Welcome to the Team/);
  await click(staff,`rd:apply:approve:${a.id}`,reviewOptions(a)); assert.equal(granted.size,1);
});

test("designer applications grant shared and selected department roles, not unselected departments",async()=>{
  await click(designer,"rd:apply:designer-form",{modal:true,values:{experience:"Design work",motivation:"I enjoy making liveries.",link:"https://example.com/portfolio"},fields:["Liveries","Graphics"]});
  let a=await saved(designer); assert.deepEqual(a.fields,["Liveries","Graphics"]); assert.equal(a.reviewChannelId,config.channels.designerApplicationLogs);
  await click(staff,`rd:apply:approve:${a.id}`,reviewOptions(a)); a=await saved(designer);
  assert.equal(a.status,"approved"); assert.deepEqual(granted.get(designer),[...config.applications.designerRoles,"1585424993578389625","1585425808745562192"]);
  assert.match(serialize(deliveries.at(-1)?.payload),/90% pay rate/);
  assert.equal(a.portfolioPending,false); assert.equal(createdPortfolios.length,1);
  assert.equal(createdPortfolios[0]?.name,"Designer's Portfolio");
  assert.deepEqual(createdPortfolios[0]?.appliedTags,[config.portfolios.tags.Liveries,config.portfolios.tags.Graphics]);
  await click(staff,`rd:apply:approve:${a.id}`,reviewOptions(a)); assert.equal(createdPortfolios.length,1);
});

test("packer showcase files are saved privately and denials include reason, reviewer and a 24-hour cooldown",async(t)=>{
  const oldFetch=globalThis.fetch; t.after(()=>{globalThis.fetch=oldFetch;});
  globalThis.fetch=async()=>new Response(Buffer.from("p"));
  await click(packer,"rd:apply:packer-form",{modal:true,values:{packages:"A livery pack"},fields:["Liveries","Branding"],uploads:[{name:"preview.png",size:1,contentType:"image/png",url:"https://cdn.discordapp.com/attachments/1/2/preview.png"}]});
  let a=await saved(packer); assert.equal(a.reviewChannelId,config.channels.packerApplicationLogs); assert.ok(a.portfolioMessageId); assert.equal(a.files?.length,1);
  assert.equal(await readFile(path.join(directory,a.files![0]!.relativePath.replace(/^data\//,"")),"utf8"),"p");
  assert.deepEqual(app.acceptanceRoles(a),[...config.applications.packerRoles,"1585424985772654612","1585424990046523392"]);
  assert.match(serialize(app.decisionPayload({...a,status:"approved"}).components),/85% per package/);
  assert.match(await click(staff,`rd:apply:deny:${a.id}`,reviewOptions(a)),/Reason for denial/);
  await click(staff,`rd:apply:deny-form:${a.id}`,reviewOptions(a,{modal:true,values:{reason:"Please provide more examples."}})); a=await saved(packer);
  assert.equal(a.status,"denied"); assert.equal(a.reviewer,staff); assert.equal(a.reason,"Please provide more examples."); assert.equal(granted.has(packer),false);
  assert.match(serialize(deliveries.at(-1)?.payload),/Application Denied/); assert.match(serialize(deliveries.at(-1)?.payload),/Please provide more examples/);
  assert.match(await click(packer,"rd:apply:packer"),/reapply/);
  assert.equal(app.applicationBlock([a],packer,"packer",a.decidedAt!+24*3600000),undefined);
});
