import { test, expect } from 'bun:test';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AntigravityService, antigravityTurnArgs, parseAntigravityModels, parseAntigravityUsage } from '../antigravity-service.js';

test('Antigravity full access requires the explicit server validated mode', () => {
  const restricted = antigravityTurnArgs({ prompt: 'task', model: 'gemini-test-low' });
  expect(restricted).toContain('--sandbox');
  expect(restricted).not.toContain('--dangerously-skip-permissions');
  const full = antigravityTurnArgs({ prompt: 'task', model: 'gemini-test-low', permissionMode: 'full' });
  expect(full).toContain('--dangerously-skip-permissions');
  expect(full).toContain('{"enableTerminalSandbox":false}');
  expect(full).not.toContain('--sandbox');
  expect(() => antigravityTurnArgs({ prompt: 'task', model: 'gemini-test-low', permissionMode: 'other' })).toThrow();
});

test('Antigravity CLI model and quota output is parsed without inventing missing data', () => {
  expect(parseAntigravityModels('Fetching available models...\ngemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)\n')).toEqual([
    { id: 'gemini-4-hydrogen-low', label: 'Gemini 4 Hydrogen (Low)' },
  ]);
  expect(parseAntigravityUsage(JSON.stringify({ status: 'SUCCESS', command: { data: { groups: [{
    name: 'Gemini Models', buckets: [{ name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.973, reset_time: '2026-12-09T11:49:02Z' }],
  }] } } }))).toEqual([{ name: 'Gemini Models', buckets: [{ name: 'Five Hour Limit Remaining', window: '5h', remaining: 0.973, resetTime: '2026-12-09T11:49:02Z' }] }]);
});

test('Antigravity sessions stream replies, persist history, and reject unknown models and paths', async () => {
  const root = await mkdtemp(join(tmpdir(), 'antigravity-webui-test-'));
  const cli = join(root, 'agy');
  const storePath = join(root, 'history.json');
  let service: AntigravityService | null = null;
  try {
    await writeFile(cli, `#!/usr/bin/env node
const args=process.argv.slice(2);
if(args[0]==='models'){console.log('gemini-test-low\\tGemini Test (Low)');process.exit(0)}
if(args[0]==='usage'){console.log(JSON.stringify({status:'SUCCESS',command:{data:{groups:[]}}}));process.exit(0)}
const id=args.includes('--conversation')?args[args.indexOf('--conversation')+1]:'test-conversation';
if(args.includes('--input-format')){
  let buf='';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data',chunk=>{
    buf+=chunk;
    for(let i;(i=buf.indexOf('\\n'))>=0;){
      const line=buf.slice(0,i).trim();
      buf=buf.slice(i+1);
      if(!line)continue;
      const msg=JSON.parse(line);
      const prompt=msg.message?.content||'';
      console.log(JSON.stringify({event:'init',conversation_id:id,init:{model:'gemini-test-low'}}));
      console.log(JSON.stringify({event:'step_update',step_update:{step_index:1,state:'DONE',step_type:'agent_response',text_delta:'Reply: '+prompt}}));
      console.log(JSON.stringify({event:'result',result:{conversation_id:id,status:'SUCCESS',response:'Reply: '+prompt,usage:{total_tokens:5}}}));
    }
  });
}else{
  const prompt=args[args.indexOf('-p')+1];
  console.log(JSON.stringify({event:'init',conversation_id:id,init:{model:'gemini-test-low'}}));
  console.log(JSON.stringify({event:'step_update',step_update:{step_index:1,state:'DONE',step_type:'agent_response',text_delta:'Reply: '+prompt}}));
  console.log(JSON.stringify({event:'result',result:{conversation_id:id,status:'SUCCESS',response:'Reply: '+prompt,usage:{total_tokens:5}}}));
}
`);
    await chmod(cli, 0o700);
    service = new AntigravityService({ cli, storePath, defaultCwd: root, allowedRoots: [root] });
    expect((await service.models()).map(model => model.id)).toEqual(['gemini-test-low']);
    const events: Array<{ type: string; data: any }> = [];
    await service.turn({ cwd: root, model: 'gemini-test-low', prompt: 'hello' }, (type, data) => events.push({ type, data }));
    expect(events.map(event => event.type)).toContain('delta');
    expect(events.at(-1)?.data.response).toBe('Reply: hello');
    const sessionId = events.find(event => event.type === 'session')?.data.id;
    await service.turn({ sessionId, model: 'gemini-test-low', prompt: 'again' }, () => {});
    const restored = new AntigravityService({ cli, storePath, defaultCwd: root, allowedRoots: [root] });
    expect(restored.get(sessionId).messages.map(message => message.text)).toEqual(['hello', 'Reply: hello', 'again', 'Reply: again']);
    expect(restored.get(sessionId).conversationId).toBe('test-conversation');
    const imgPath = join(root, 'shot.png');
    await writeFile(imgPath, Buffer.from([137, 80, 78, 71]));
    const imgEvents: Array<{ type: string; data: any }> = [];
    await service.turn({ sessionId, model: 'gemini-test-low', prompt: '', images: [imgPath] }, (type, data) => imgEvents.push({ type, data }));
    expect(imgEvents.at(-1)?.data.response).toContain(`Attached image: ${JSON.stringify(imgPath)}`);
    expect(service.get(sessionId).messages.at(-2)?.images).toEqual([imgPath]);
    await expect(service.turn({ cwd: root, model: '--other-flag', prompt: 'hello' }, () => {})).rejects.toThrow('Select an available');
    await expect(service.turn({ cwd: '/etc', model: 'gemini-test-low', prompt: 'hello' }, () => {})).rejects.toThrow('outside allowed roots');
    expect(JSON.parse(await readFile(storePath, 'utf8')).sessions).toHaveLength(1);
  } finally {
    service?.close?.();
    await rm(root, { recursive: true, force: true });
  }
});
