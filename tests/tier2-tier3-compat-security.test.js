'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const {
  canRestoreToolCallReplayIdentity,
  applyToolCallReplayItem,
  newState
} = require('../src/agy-session-state');
const {
  buildDirectRequest,
  foldCommentaryBetweenCallAndResponse,
  stripCrossFamilyThoughtSignatures
} = require('../src/direct-provider');
const { normalizeResponses } = require('../src/protocol');
const {
  compileSchema,
  SchemaContractError,
  MAX_REF_EXPANSION_NODES
} = require('../src/schema-engine');
const { cleanToolSchema } = require('../src/legacy-tool-schema');
const { publicModels, isUnlistedOfficialModel } = require('../src/model-visibility');
const { ModelSettings } = require('../src/model-settings');
const { ProxyManager, parseProxyCredentials, classifyProxyCheckError } = require('../src/proxy-manager');

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// --- Tier 2.1: Reject stale Claude tool replay identity ---
test('Tier 2.1: rejects stale Claude tool replay identity for distinct non-empty retry call IDs', () => {
  assert.equal(canRestoreToolCallReplayIdentity({ currentId: 'call_current', nativeId: 'call_previous', legacyToolName: 'Edit' }), false);
  assert.equal(canRestoreToolCallReplayIdentity({ currentId: 'call_second', nativeId: 'call_second', legacyToolName: 'Edit' }), true);
  assert.equal(canRestoreToolCallReplayIdentity({ currentId: 'Edit-12345', nativeId: 'call_native_1', legacyToolName: 'Edit' }), true);
  assert.equal(canRestoreToolCallReplayIdentity({ currentId: '', nativeId: 'call_native_1', legacyToolName: 'Edit' }), true);

  const contents = [
    { role: 'user', parts: [{ text: 'edit files' }] },
    {
      role: 'model',
      parts: [
        { functionCall: { id: 'call_current', name: 'Edit', args: { path: 'a', replace_all: false } } },
        { functionCall: { id: 'call_second', name: 'Edit', args: { path: 'b' } } },
        { functionCall: { id: 'Edit-legacy99', name: 'Edit', args: { path: 'c' } } }
      ]
    },
    {
      role: 'model',
      parts: [
        { functionResponse: { id: 'call_current', name: 'Edit', response: { result: 'a' } } },
        { functionResponse: { id: 'call_second', name: 'Edit', response: { result: 'b' } } },
        { functionResponse: { id: 'Edit-legacy99', name: 'Edit', response: { result: 'c' } } }
      ]
    }
  ];

  // Stale replay item for a retry call with a new non-empty ID must be rejected
  const staleRes = applyToolCallReplayItem(contents, 1, 0, {
    call_id: 'call_previous',
    name: 'Edit',
    thoughtSignature: 'stale-previous-sig'
  }, { legacyToolName: 'Edit' });
  assert.equal(staleRes.changed, false);
  assert.equal(staleRes.contents[1].parts[0].functionCall.id, 'call_current');
  assert.equal(staleRes.contents[1].parts[0].thoughtSignature, undefined);

  // Matching sibling ID restores signature cleanly
  const siblingRes = applyToolCallReplayItem(staleRes.contents, 1, 1, {
    call_id: 'call_second',
    name: 'Edit',
    thoughtSignature: 'current-sibling-sig'
  }, { legacyToolName: 'Edit' });
  assert.equal(siblingRes.changed, true);
  assert.equal(siblingRes.contents[1].parts[1].thoughtSignature, 'current-sibling-sig');

  // Legacy `<tool>-<suffix>` fallback ID restores native ID and rewrites matching functionResponse
  const legacyRes = applyToolCallReplayItem(siblingRes.contents, 1, 2, {
    call_id: 'call_native_c',
    name: 'Edit',
    thoughtSignature: 'legacy-sig'
  }, { legacyToolName: 'Edit' });
  assert.equal(legacyRes.changed, true);
  assert.equal(legacyRes.contents[1].parts[2].functionCall.id, 'call_native_c');
  assert.equal(legacyRes.contents[1].parts[2].thoughtSignature, 'legacy-sig');
  assert.equal(legacyRes.contents[2].parts[2].functionResponse.id, 'call_native_c');
});

// --- Tier 2.2: Fold commentary wedged between tool call and tool result ---
test('Tier 2.2: folds plain commentary wedged between functionCall and functionResponse for both Claude and Gemini', () => {
  const contents = [
    { role: 'user', parts: [{ text: 'go' }] },
    { role: 'model', parts: [{ text: 'thinking', thought: true }] },
    { role: 'model', parts: [{ functionCall: { id: 'c1', name: 'exec', args: {} } }] },
    { role: 'model', parts: [{ text: 'First note.' }] },
    { role: 'model', parts: [{ text: 'Second note.' }] },
    { role: 'model', parts: [{ functionResponse: { id: 'c1', name: 'exec', response: { result: 'ok' } } }] }
  ];
  const folded = foldCommentaryBetweenCallAndResponse(contents);
  assert.equal(folded, 2);
  assert.equal(contents.length, 4);
  assert.equal(contents[1].parts[0].thought, true);
  assert.deepEqual(contents[2].parts.map((p) => p.text || p.functionCall.id), ['First note.', 'Second note.', 'c1']);
  assert.equal(contents[3].parts[0].functionResponse.id, 'c1');

  // Leaves non-wedged or thought-containing turns untouched
  const trailingOnly = [
    { role: 'user', parts: [{ text: 'go' }] },
    { role: 'model', parts: [{ functionCall: { id: 'c1', name: 'exec', args: {} } }] },
    { role: 'model', parts: [{ text: 'done without response' }] }
  ];
  assert.equal(foldCommentaryBetweenCallAndResponse(trailingOnly), 0);
  assert.equal(trailingOnly.length, 3);

  const withThought = [
    { role: 'user', parts: [{ text: 'go' }] },
    { role: 'model', parts: [{ functionCall: { id: 'c1', name: 'exec', args: {} } }] },
    { role: 'model', parts: [{ text: 'hm', thought: true }] },
    { role: 'model', parts: [{ functionResponse: { id: 'c1', name: 'exec', response: { result: 'ok' } } }] }
  ];
  assert.equal(foldCommentaryBetweenCallAndResponse(withThought), 0);
  assert.equal(withThought.length, 4);

  // End-to-end through buildDirectRequest for BOTH Claude and Gemini models
  const normalized = {
    protocol: 'anthropic',
    messages: [
      { role: 'user', parts: [{ type: 'text', text: 'run' }] },
      { role: 'assistant', parts: [{ type: 'tool_call', id: 'call_1', name: 'run_cmd', arguments: { cmd: 'ls' } }] },
      { role: 'assistant', parts: [{ type: 'text', text: 'Running the command now.' }] },
      { role: 'user', parts: [{ type: 'tool_result', id: 'call_1', name: 'run_cmd', content: 'ok' }] }
    ],
    tools: [{ name: 'run_cmd', description: 'run', schema: { type: 'object', properties: { cmd: { type: 'string' } } } }]
  };
  for (const model of ['claude-opus-5-5-high', 'gemini-4-hydrogen-high']) {
    const req = buildDirectRequest(normalized, model, 'proj', 'sess');
    const c = req.request.contents;
    const callIdx = c.findIndex((item) => item.parts.some((p) => p.functionCall));
    const respIdx = c.findIndex((item) => item.parts.some((p) => p.functionResponse));
    assert.equal(respIdx, callIdx + 1, `${model}: functionResponse must immediately follow functionCall turn`);
    const parts = c[callIdx].parts;
    assert.equal(parts[0].text, 'Running the command now.');
    assert.ok(parts[1].functionCall);
  }
});

// --- Tier 2.3: Drop cross-family thoughtSignature ---
test('Tier 2.3: drops incompatible thoughtSignature across Claude <-> Gemini model switches while preserving same-family signatures', () => {
  const geminiSig = Buffer.from('gemini-thought-sig').toString('base64');
  const claudeSig = Buffer.from('claude-thought-sig').toString('base64');

  // Unit check: Gemini -> Claude strips signature
  const toClaude = [
    { role: 'model', parts: [{ functionCall: { id: 'c1', name: 'read', args: {} }, thoughtSignature: geminiSig }] }
  ];
  stripCrossFamilyThoughtSignatures(toClaude, 'claude-opus-5-5-high', { previousModel: 'gemini-4-hydrogen-high' });
  assert.equal(toClaude[0].parts[0].thoughtSignature, undefined);

  // Unit check: Claude -> Gemini strips Claude signature
  const toGemini = [
    { role: 'model', parts: [{ functionCall: { id: 'c1', name: 'read', args: {} }, thoughtSignature: claudeSig }] }
  ];
  stripCrossFamilyThoughtSignatures(toGemini, 'gemini-4-hydrogen-high', { previousModel: 'claude-opus-5-5-high' });
  assert.equal(toGemini[0].parts[0].thoughtSignature, undefined);

  // End-to-end buildDirectRequest: switching session state from Claude -> Gemini strips foreign signature and falls back to sentinel
  const stateFromClaude = { ...newState('owner', 'key'), currentModel: 'claude-opus-5-5-high' };
  const normalized = {
    protocol: 'responses',
    messages: [
      { role: 'user', parts: [{ type: 'text', text: 'check' }] },
      { role: 'assistant', parts: [{ type: 'tool_call', id: 'c1', name: 'lookup', arguments: { q: 'x' }, thoughtSignature: claudeSig }] },
      { role: 'user', parts: [{ type: 'tool_result', id: 'c1', name: 'lookup', content: 'done' }] }
    ],
    tools: [{ name: 'lookup', description: 'lookup', schema: { type: 'object', properties: { q: { type: 'string' } } } }]
  };
  const geminiReq = buildDirectRequest(normalized, 'gemini-4-hydrogen-high', 'proj', 'sess', '', null, { state: stateFromClaude });
  const geminiCallPart = geminiReq.request.contents.flatMap((c) => c.parts).find((p) => p.functionCall);
  assert.equal(geminiCallPart.thoughtSignature, 'skip_thought_signature_validator');

  // Switching session state from Gemini -> Claude drops Gemini signature completely (no sentinel for Claude)
  const stateFromGemini = { ...newState('owner', 'key'), currentModel: 'gemini-4-hydrogen-high' };
  const normalizedGeminiSig = {
    ...normalized,
    messages: [
      normalized.messages[0],
      { role: 'assistant', parts: [{ type: 'tool_call', id: 'c1', name: 'lookup', arguments: { q: 'x' }, thoughtSignature: geminiSig }] },
      normalized.messages[2]
    ]
  };
  const claudeReq = buildDirectRequest(normalizedGeminiSig, 'claude-opus-5-5-high', 'proj', 'sess', '', null, { state: stateFromGemini });
  const claudeCallPart = claudeReq.request.contents.flatMap((c) => c.parts).find((p) => p.functionCall);
  assert.equal(claudeCallPart.thoughtSignature, undefined);

  // Same-family Gemini -> Gemini preserves genuine client-carried signature
  const stateSameGemini = { ...newState('owner', 'key'), currentModel: 'gemini-4-hydrogen-high' };
  const sameReq = buildDirectRequest(normalizedGeminiSig, 'gemini-4-hydrogen-high', 'proj', 'sess', '', null, { state: stateSameGemini });
  const sameCallPart = sameReq.request.contents.flatMap((c) => c.parts).find((p) => p.functionCall);
  assert.equal(sameCallPart.thoughtSignature, geminiSig);
});

// --- Tier 2.4: Codex Desktop 0.179+ delegated thread compatibility ---
test('Tier 2.4: handles orphan <codex_delegation> function_call_output as user text while still rejecting arbitrary orphan tool outputs', () => {
  const delegationPayload = {
    model: 'gemini-4-hydrogen-high',
    input: [
      {
        type: 'function_call_output',
        call_id: 'call_delegated_init',
        output: '<codex_delegation task_id="t1">\nInvestigate build failure.\n</codex_delegation>'
      }
    ]
  };
  const normalized = normalizeResponses(delegationPayload);
  assert.equal(normalized.messages.length, 1);
  assert.equal(normalized.messages[0].role, 'user');
  assert.equal(normalized.messages[0].parts.some((p) => p.type === 'tool_result'), false);
  assert.match(normalized.messages[0].parts[0].text, /<codex_delegation/);
  // Must succeed through buildDirectRequest without invalid_tool_history (400)
  const direct = buildDirectRequest(normalized, 'gemini-4-hydrogen-high', 'proj', 'sess');
  assert.ok(direct.request.contents.length >= 1);

  // Arbitrary orphan function_call_output without <codex_delegation> still rejects with invalid_tool_history
  const orphanNormalized = normalizeResponses({
    model: 'gemini-4-hydrogen-high',
    input: [{ type: 'function_call_output', call_id: 'call_orphan', output: 'raw tool output' }]
  });
  assert.equal(orphanNormalized.messages[0].parts[0].type, 'tool_result');
  assert.throws(
    () => buildDirectRequest(orphanNormalized, 'gemini-4-hydrogen-high', 'proj', 'sess'),
    (err) => err.code === 'invalid_tool_history' && err.status === 400
  );

  // Matched function_call + function_call_output (even with <codex_delegation> text) stays tool_result
  const matchedNormalized = normalizeResponses({
    model: 'gemini-4-hydrogen-high',
    input: [
      { role: 'user', content: 'delegate' },
      { type: 'function_call', call_id: 'call_1', name: 'create_thread', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_1', output: '<codex_delegation>ok</codex_delegation>' }
    ],
    tools: [{ type: 'function', name: 'create_thread', parameters: { type: 'object', properties: {} } }]
  });
  assert.equal(matchedNormalized.messages[2].parts[0].type, 'tool_result');
  assert.doesNotThrow(() => buildDirectRequest(matchedNormalized, 'gemini-4-hydrogen-high', 'proj', 'sess'));
});

// --- Tier 3.1: JSON Schema diamond $ref expansion node budget ---
test('Tier 3.1: enforces MAX_REF_EXPANSION_NODES = 10_000 on diamond $ref graphs while allowing normal recursive schemas', () => {
  assert.equal(MAX_REF_EXPANSION_NODES, 10_000);

  // Build a 16-level diamond $ref DAG: 2^16 = 65,536 expanded nodes, tiny JSON (< 2 KB)
  const defs = {};
  for (let i = 0; i < 16; i += 1) {
    defs[`n${i}`] = {
      type: 'object',
      properties: {
        left: { $ref: `#/$defs/n${i + 1}` },
        right: { $ref: `#/$defs/n${i + 1}` }
      }
    };
  }
  defs.n16 = { type: 'string' };
  const diamondSchema = { $defs: defs, $ref: '#/$defs/n0' };

  const start = Date.now();
  assert.throws(
    () => compileSchema(diamondSchema),
    (err) => err instanceof SchemaContractError && err.status === 400 && err.code === 'invalid_tool_schema'
  );
  assert.ok(Date.now() - start < 2000, 'diamond $ref rejection must be fast');

  // Legacy cleaner also stays bounded and finishes quickly on diamond $ref
  const cleanStart = Date.now();
  const cleaned = cleanToolSchema(diamondSchema);
  assert.equal(cleaned.type, 'object');
  assert.ok(Date.now() - cleanStart < 2000, 'cleanToolSchema must stay bounded on diamond $ref');

  // Legitimate recursive schema compiles and validates cleanly
  const recursiveSchema = {
    $defs: {
      node: {
        type: 'object',
        properties: {
          value: { type: 'string' },
          next: { $ref: '#/$defs/node' }
        },
        required: ['value']
      }
    },
    $ref: '#/$defs/node'
  };
  const validate = compileSchema(recursiveSchema);
  assert.equal(validate({ value: 'a', next: { value: 'b' } }), true);
  assert.equal(validate({ value: 123 }), false);
});

// --- Tier 3.2: hide_unlisted_official_models toggle ---
test('Tier 3.2: hide_unlisted_official_models defaults to false and filters unlisted official models when enabled', (t) => {
  const dir = makeTempDir(t, 'agy-hide-unlisted-');
  const settings = new ModelSettings({ configDir: dir });

  // Default is false (no breaking change)
  assert.equal(settings.hideUnlistedOfficialModels({}), false);
  const sample = ['gemini-4-hydrogen-high', 'gemini-3.5-flash-lite', 'MODEL_PLACEHOLDER_M99', 'tab_internal_x', 'claude-opus-5-6-high'];
  assert.deepEqual(publicModels(sample, { hideUnlistedOfficialModels: false }), sample);

  // Env toggle works when setting is not explicitly persisted
  assert.equal(settings.hideUnlistedOfficialModels({ ANTIGRAVITY_HIDE_UNLISTED_OFFICIAL_MODELS: '1' }), true);
  assert.equal(settings.hideUnlistedOfficialModels({ ANTIGRAVITY_HIDE_UNLISTED_OFFICIAL_MODELS: 'true' }), true);

  // Explicit persisted setting takes precedence and persists across reloads
  const updated = settings.updateGlobalSettings({ hide_unlisted_official_models: true });
  assert.equal(updated.hide_unlisted_official_models, true);
  assert.equal(new ModelSettings({ configDir: dir }).hideUnlistedOfficialModels({}), true);

  assert.equal(isUnlistedOfficialModel('gemini-3.5-flash-lite'), true);
  assert.equal(isUnlistedOfficialModel('MODEL_PLACEHOLDER_M402'), true);
  assert.equal(isUnlistedOfficialModel('custom-model', { isInternal: true }), true);
  assert.equal(isUnlistedOfficialModel('gemini-4-hydrogen-high'), false);

  const filtered = publicModels(sample, { hideUnlistedOfficialModels: true });
  assert.deepEqual(filtered, ['gemini-4-hydrogen-high', 'claude-opus-5-6-high']);
});

// --- Tier 3.3: Proxy URL percent-decoding & enhanced health check ---
test('Tier 3.3: percent-decodes proxy credentials, verifies real CONNECT auth with special chars, and distinguishes 407 vs timeout/network while failing closed', async (t) => {
  const parsed = parseProxyCredentials('http://user%40corp.com:p%40ss%3Aw%23rd%251@127.0.0.1:8080/');
  assert.equal(parsed.uri, 'http://127.0.0.1:8080');
  assert.equal(parsed.username, 'user@corp.com');
  assert.equal(parsed.password, 'p@ss:w#rd%1');
  assert.equal(
    parsed.token,
    `Basic ${Buffer.from('user@corp.com:p@ss:w#rd%1', 'utf8').toString('base64')}`
  );

  // Real CONNECT proxy requiring decoded Basic auth with special chars
  const expectedAuth = parsed.token;
  let receivedAuth = '';
  const sockets = new Set();
  const proxyServer = http.createServer();
  proxyServer.on('connect', (req, socket, head) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    receivedAuth = req.headers['proxy-authorization'] || '';
    if (receivedAuth !== expectedAuth) {
      socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="test"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      return;
    }
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    let raw = head.toString();
    socket.on('data', (chunk) => {
      raw += chunk;
      if (raw.includes('\r\n\r\n')) {
        socket.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nOK');
      }
    });
  });
  await new Promise((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
  const port = proxyServer.address().port;
  t.after(async () => {
    for (const s of sockets) s.destroy();
    await new Promise((resolve) => proxyServer.close(resolve));
  });

  const dir = makeTempDir(t, 'agy-proxy-tier3-');
  const pm = new ProxyManager({ configDir: dir });
  t.after(async () => pm.close());

  // Malformed percent-encoding rejected eagerly
  assert.throws(() => pm.upsert({ id: 'bad', url: `http://user%ZZ:pass@127.0.0.1:${port}` }), /百分号编码/);

  // Good encoded credentials succeed end-to-end through CONNECT tunnel
  pm.upsert({ id: 'good', url: `http://user%40corp.com:p%40ss%3Aw%23rd%251@127.0.0.1:${port}` });
  pm.bind('acc-1', 'good');
  const res = await pm.accountFetch('acc-1')('http://unresolvable.invalid/');
  assert.equal(await res.text(), 'OK');
  assert.equal(receivedAuth, expectedAuth);

  // Wrong password -> proxy returns 407, check() classifies as proxy_auth_failed (status 407) without leaking password
  const pmCheck = new ProxyManager({
    configDir: makeTempDir(t, 'agy-proxy-check-'),
    agentFactory: () => ({ close() {} }),
    fetchImpl: async (_url, init) => {
      if (init.nativeProxy.includes('9001')) return new Response('', { status: 407 });
      if (init.nativeProxy.includes('9002')) throw Object.assign(new Error('proxy auth 407 secret-pw'), { statusCode: 407 });
      if (init.nativeProxy.includes('9003')) throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
      throw new Error('ECONNREFUSED secret-pw');
    }
  });
  t.after(async () => pmCheck.close());
  pmCheck.upsert({ id: 'p407-resp', url: 'http://u:secret-pw@127.0.0.1:9001' });
  pmCheck.upsert({ id: 'p407-err', url: 'http://u:secret-pw@127.0.0.1:9002' });
  pmCheck.upsert({ id: 'ptimeout', url: 'http://u:secret-pw@127.0.0.1:9003' });
  pmCheck.upsert({ id: 'pnet', url: 'http://u:secret-pw@127.0.0.1:9004' });

  const c1 = await pmCheck.check('p407-resp');
  assert.equal(c1.ok, false);
  assert.equal(c1.status, 407);
  assert.equal(c1.errorType, 'proxy_auth_failed');
  assert.match(c1.error, /407/);

  const c2 = await pmCheck.check('p407-err');
  assert.equal(c2.ok, false);
  assert.equal(c2.status, 407);
  assert.equal(c2.errorType, 'proxy_auth_failed');
  assert.equal(JSON.stringify(c2).includes('secret-pw'), false);

  const c3 = await pmCheck.check('ptimeout');
  assert.equal(c3.ok, false);
  assert.equal(c3.errorType, 'timeout');

  const c4 = await pmCheck.check('pnet');
  assert.equal(c4.ok, false);
  assert.equal(c4.errorType, 'network');
  assert.equal(JSON.stringify(c4).includes('secret-pw'), false);

  assert.equal(classifyProxyCheckError({ cause: { statusCode: 407 } }).errorType, 'proxy_auth_failed');
});
