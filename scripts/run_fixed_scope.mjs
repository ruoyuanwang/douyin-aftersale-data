// ego-browser adapter: prepend `const runConfig = {...};` and execute the full
// source in its documented Node.js environment. Do not run with plain `node`.
// Other hosts can import workflow.mjs and supply supported page.evaluate objects.
const {pathToFileURL}=await import('node:url');
const {join,dirname}=await import('node:path');
if(typeof runConfig==='undefined'||typeof taskSpace!=='function')
  throw new Error('请在浏览器工具的 Node.js 环境传入 runConfig；普通 Node 无 taskSpace');
const {spaceId,pageId,merchantPageId,skillDir,collector,...options}=runConfig;
const scripts=skillDir?join(skillDir,'scripts'):collector?dirname(collector):null;
if(!scripts||!pageId||!merchantPageId)throw new Error('需填写 skillDir、pageId、merchantPageId');
const {runWorkflow}=await import(pathToFileURL(join(scripts,'workflow.mjs')).href);
const space=await taskSpace(spaceId);
const result=await runWorkflow(options,{merchant:space.page(merchantPageId),flypigeon:space.page(pageId)});
console.log(JSON.stringify(Object.fromEntries(Object.entries(result).filter(([key])=>key!=='runs')),null,2));
