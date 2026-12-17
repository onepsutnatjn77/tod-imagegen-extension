const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function load(site) {
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'sites', site), 'utf8'), {
    module, setTimeout, location: { origin: 'https://chatgpt.com', pathname: '/' },
  });
  return module.exports;
}

const ChatGPTImageGen = load('chatgpt_imagegen.js');
const WebChat = load('web_chat.js');

async function main() {
  const originalEditor = ChatGPTImageGen.editor;
  try {
    const copy = { textContent: 'Create image', querySelectorAll: () => [{ remove() { copy.textContent = ''; } }] };
    ChatGPTImageGen.editor = () => ({ cloneNode: () => copy, getAttribute: () => null, querySelector: () => null });
    assert.equal(ChatGPTImageGen.composerText(), '', 'tool chip is not a draft');

    ChatGPTImageGen.editor = () => ({
      cloneNode: () => ({ textContent: 'My saved draft', querySelectorAll: () => [] }),
      getAttribute: () => null, querySelector: () => null,
    });
    assert.equal(ChatGPTImageGen.composerText(), 'My saved draft', 'a real draft is preserved');

    ChatGPTImageGen.editor = () => ({
      cloneNode: () => ({ textContent: 'Ask anything', querySelectorAll: () => [] }),
      getAttribute: (name) => name === 'data-placeholder' ? 'Ask anything' : null,
      querySelector: () => null,
    });
    assert.equal(ChatGPTImageGen.composerText(), '', 'placeholder text is not a draft');

    let imageMode = true;
    const close = { getAttribute: (name) => name === 'aria-label' ? 'Remove Create image' : null,
      click: () => { imageMode = false; } };
    const hint = { parentElement: { querySelectorAll: () => [close] } };
    ChatGPTImageGen.editor = () => ({ querySelector: () => hint });
    ChatGPTImageGen.ensureChatMode = async () => {};
    ChatGPTImageGen.sleep = async () => {};
    ChatGPTImageGen.imageModeSelected = () => imageMode;
    ChatGPTImageGen.waitFor = async (check) => check();
    await ChatGPTImageGen.ensureTextMode();
    assert.equal(imageMode, false, 'text jobs turn off the image tool');

    let conversationId = null;
    let submitted = false;
    let typedPrompt = null;
    const site = {
      name: 'ChatGPT', editor: () => ({ innerText: 'Saved draft' }),
      isNewChat: () => !submitted, prepare: async () => {}, composerText: () => 'Saved draft',
      replaceComposer: true, imageMode: () => false, typePrompt: async (prompt) => { typedPrompt = prompt; },
      sendButton: () => ({ isConnected: true, disabled: false, click() { submitted = true; conversationId = 'a'; } }),
      conversationId: () => conversationId, readText: () => 'OK', isStreaming: () => false,
    };
    const send = async () => ({ body: { status: 'running' } });
    const result = await WebChat.run({ job_id: 'test', prompt: 'Reply OK', timeout_s: 60 }, send, site);
    assert.equal(result.text, 'OK', 'automation tab can submit text');
    assert.equal(typedPrompt, 'Reply OK', 'automation prompt replaces stale composer text');
    console.log('text extension flow: 6 checks passed');
  } finally {
    ChatGPTImageGen.editor = originalEditor;
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
