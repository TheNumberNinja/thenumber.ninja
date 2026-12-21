// @vitest-environment jsdom
// @vitest-environment-options { "url": "http://localhost/" }

// Runs the real upload.js against the installed Uppy, driving the page the way
// a client does. Only the signing function, S3 and SweetAlert are stand-ins:
// mocking Uppy would hide a change to its API, which is what broke uploads when
// Uppy 6 removed `getUploadParameters`.
import { createServer } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

let s3;
let s3Url;
let s3Requests;
let s3Status;
let signRequests;

beforeAll(async () => {
  s3 = createServer(async (req, res) => {
    const headers = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'PUT',
      'Access-Control-Allow-Headers': 'content-type',
    };
    if (req.method === 'OPTIONS') {
      res.writeHead(200, headers).end();
      return;
    }

    let body = '';
    for await (const chunk of req) body += chunk;
    const url = new URL(req.url, s3Url);
    const status = s3Status(body);
    s3Requests.push({
      status,
      method: req.method,
      key: decodeURIComponent(url.pathname.slice(1)),
      contentType: req.headers['content-type'],
      note: url.searchParams.get('note'),
      body,
    });
    res.writeHead(status, headers).end();
  });
  await new Promise(resolve => s3.listen(0, '127.0.0.1', resolve));
  s3Url = `http://127.0.0.1:${s3.address().port}`;
});

afterAll(() => new Promise(resolve => s3.close(resolve)));

// Like the real function, the stand-in chooses the key and signs the note into
// the URL, so S3 receives whichever note was sent for that file.
async function signUpload(url, { method, body }) {
  const request = JSON.parse(body);
  signRequests.push({ url, method, ...request });
  const key = `Example Client/2026-01-01-${request.batchId}/${request.filename}`;
  return Response.json({
    url: `${s3Url}/${encodeURI(key)}?${new URLSearchParams({ note: request.note })}`,
    key,
    method: 'PUT',
    headers: { 'Content-Type': request.contentType },
  });
}

beforeEach(async () => {
  s3Requests = [];
  s3Status = () => 200;
  signRequests = [];

  document.body.innerHTML = '<p id="upload-fallback"></p><div id="uppy-dashboard"></div>';
  window.uploadConfig = { clientId: 'example-client' };
  vi.stubGlobal('fetch', vi.fn(signUpload));
  vi.stubGlobal('Swal', { fire: vi.fn() });
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  vi.spyOn(console, 'error').mockImplementation(() => {});

  vi.resetModules();
});

const loadPage = () => import('../src/assets/scripts/upload.js');

const find = selector => vi.waitUntil(() => document.querySelector(selector));

async function addFiles(...files) {
  const input = await find('input.uppy-Dashboard-input');
  Object.defineProperty(input, 'files', { value: files, configurable: true });
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

async function addNote(index, note) {
  await vi.waitUntil(() => document.querySelectorAll('.uppy-Dashboard-Item')[index]);
  document.querySelectorAll('.uppy-Dashboard-Item-action--edit')[index].click();
  const field = await find('.note-field');
  field.value = note;
  field.dispatchEvent(new Event('input', { bubbles: true }));
  await vi.waitUntil(() =>
    document.querySelector('.note-counter').textContent.startsWith(note.length)
  );
  document.querySelector('.uppy-Dashboard-FileCard-actionsBtn').click();
  await vi.waitUntil(() => !document.querySelector('.note-field'));
}

async function pressUpload() {
  (await find('.uppy-StatusBar-actionBtn--upload')).click();
}

// A failure also raises Uppy's own `error` event first; the summary popup then
// replaces it, so the last message is the one the client is left with.
const expectMessage = (icon, text) =>
  vi.waitFor(
    () =>
      expect(globalThis.Swal.fire).toHaveBeenLastCalledWith(
        expect.objectContaining({ icon, text })
      ),
    { timeout: 3000 }
  );

// What S3 is left holding, by filename: a later PUT to the same key replaces the
// earlier file, as it does in the real bucket.
const storedFiles = () =>
  Object.fromEntries(
    s3Requests
      .filter(({ status }) => status === 200)
      .map(({ key, body, note }) => [key.split('/').at(-1), { body, note }])
  );

const pdf = (name, contents) => new File([contents], name, { type: 'application/pdf' });

describe('client upload page', () => {
  beforeEach(loadPage);

  it('replaces the fallback message with the upload box', async () => {
    await find('input.uppy-Dashboard-input');
    expect(document.querySelector('#upload-fallback')).toBeNull();
  });

  it('signs a file and sends it to S3 with its type and note', async () => {
    await addFiles(pdf('statement.pdf', 'contents'));
    await addNote(0, 'June statement');
    await pressUpload();

    await expectMessage('success', '1 file(s) uploaded successfully.');
    expect(signRequests).toEqual([
      {
        url: '/.netlify/functions/sign-upload-url',
        method: 'POST',
        clientId: 'example-client',
        batchId: expect.stringMatching(UUID),
        filename: 'statement.pdf',
        contentType: 'application/pdf',
        note: 'June statement',
      },
    ]);
    expect(s3Requests).toEqual([
      {
        status: 200,
        method: 'PUT',
        key: `Example Client/2026-01-01-${signRequests[0].batchId}/statement.pdf`,
        contentType: 'application/pdf',
        note: 'June statement',
        body: 'contents',
      },
    ]);
  });

  it('stores both files, each with its own note, when two share a name', async () => {
    await addFiles(pdf('statement.pdf', 'first'), pdf('statement.pdf', 'the second'));
    await addNote(0, 'Note for the first');
    await addNote(1, 'Note for the second');
    await pressUpload();

    await expectMessage('success', '2 file(s) uploaded successfully.');
    expect(new Set(signRequests.map(({ batchId }) => batchId)).size).toBe(1);
    expect(storedFiles()).toEqual({
      'statement.pdf': { body: 'first', note: 'Note for the first' },
      'statement (2).pdf': { body: 'the second', note: 'Note for the second' },
    });
  });

  it.each([
    {
      case: 'a numbered name is already taken',
      names: ['a.pdf', 'a (2).pdf', 'a.pdf'],
      stored: ['a.pdf', 'a (2).pdf', 'a (3).pdf'],
    },
    {
      case: 'a later file already has the next numbered name',
      names: ['a.pdf', 'a.pdf', 'a (2).pdf'],
      stored: ['a.pdf', 'a (3).pdf', 'a (2).pdf'],
    },
    {
      case: 'a name has several dots or none',
      names: ['a.b.PDF', 'a.b.PDF', 'README', 'README'],
      stored: ['a.b.PDF', 'a.b (2).PDF', 'README', 'README (2)'],
    },
  ])('keeps every file when $case', async ({ names, stored }) => {
    await addFiles(...names.map((name, i) => pdf(name, 'x'.repeat(i + 1))));
    await pressUpload();

    await expectMessage('success', `${names.length} file(s) uploaded successfully.`);
    const expected = stored.map((name, i) => [name, { body: 'x'.repeat(i + 1), note: '' }]);
    expect(storedFiles()).toEqual(Object.fromEntries(expected));
  });

  it('does not replace an uploaded file when one with the same name is retried', async () => {
    s3Status = body => (body === 'the second' ? 403 : 200);
    await addFiles(pdf('statement.pdf', 'first'), pdf('statement.pdf', 'the second'));
    await pressUpload();
    await expectMessage('error', '1 file(s) uploaded, but 1 failed.');

    s3Status = () => 200;
    (await find('.uppy-StatusBar-actionBtn--retry')).click();

    await expectMessage('success', '1 file(s) uploaded successfully.');
    expect(storedFiles()).toMatchObject({
      'statement.pdf': { body: 'first' },
      'statement (2).pdf': { body: 'the second' },
    });
  });

  it('numbers a repeated name without counting files from a finished batch', async () => {
    await addFiles(pdf('a (2).pdf', 'finished'));
    await pressUpload();
    await expectMessage('success', '1 file(s) uploaded successfully.');

    (await find('.uppy-DashboardContent-addMore')).click();
    await addFiles(pdf('a.pdf', 'first'), pdf('a.pdf', 'the second'));
    await pressUpload();

    await expectMessage('success', '2 file(s) uploaded successfully.');
    expect(signRequests.map(({ filename }) => filename)).toEqual([
      'a (2).pdf',
      'a.pdf',
      'a (2).pdf',
    ]);
    expect(new Set(s3Requests.map(({ key }) => key)).size).toBe(3);
  });

  it('sends a file of unknown type as application/octet-stream', async () => {
    await addFiles(new File(['contents'], 'export.unknown'));
    await pressUpload();

    await expectMessage('success', '1 file(s) uploaded successfully.');
    expect(signRequests[0]).toMatchObject({ contentType: 'application/octet-stream', note: '' });
    expect(s3Requests[0]).toMatchObject({ contentType: 'application/octet-stream' });
  });

  it('shows a failure message when the signing function returns an error', async () => {
    fetch.mockResolvedValue(Response.json({ error: 'Client not found' }, { status: 404 }));
    await addFiles(pdf('statement.pdf', 'contents'));
    await pressUpload();

    await expectMessage('error', 'Upload failed. Please try again.');
    expect(s3Requests).toEqual([]);
  });

  it('says how many files failed when S3 refuses some of them', async () => {
    s3Status = body => (body === 'refused' ? 403 : 200);
    await addFiles(pdf('a.pdf', 'accepted'), pdf('b.pdf', 'refused'));
    await pressUpload();

    await expectMessage('error', '1 file(s) uploaded, but 1 failed.');
  });

  it('refuses blocked file types and files over 50 MB', async () => {
    const tooBig = pdf('big.pdf', '');
    Object.defineProperty(tooBig, 'size', { value: 50 * 1024 * 1024 + 1 });
    await addFiles(new File(['contents'], 'run.exe'), tooBig, pdf('statement.pdf', 'contents'));
    await pressUpload();

    await expectMessage('success', '1 file(s) uploaded successfully.');
    expect(signRequests.map(({ filename }) => filename)).toEqual(['statement.pdf']);
  });
});

describe('client upload page when Uppy cannot be set up', () => {
  it('keeps the fallback message and shows no upload box', async () => {
    const { default: AwsS3 } = await import('@uppy/aws-s3');
    const install = vi.spyOn(AwsS3.prototype, 'install').mockImplementation(() => {
      throw new TypeError('option removed');
    });

    await expect(loadPage()).rejects.toThrow('option removed');
    install.mockRestore();

    expect(document.querySelector('#upload-fallback')).not.toBeNull();
    expect(document.querySelector('#uppy-dashboard').childElementCount).toBe(0);
  });
});
