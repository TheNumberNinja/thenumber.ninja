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
    s3Requests.push({
      method: req.method,
      key: decodeURIComponent(url.pathname.slice(1)),
      contentType: req.headers['content-type'],
      note: url.searchParams.get('note'),
      body,
    });
    res.writeHead(s3Status(body), headers).end();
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
        method: 'PUT',
        key: `Example Client/2026-01-01-${signRequests[0].batchId}/statement.pdf`,
        contentType: 'application/pdf',
        note: 'June statement',
        body: 'contents',
      },
    ]);
  });

  it('keeps each note with its own file when two files share a name', async () => {
    await addFiles(pdf('statement.pdf', 'first'), pdf('statement.pdf', 'the second'));
    await addNote(0, 'Note for the first');
    await addNote(1, 'Note for the second');
    await pressUpload();

    await expectMessage('success', '2 file(s) uploaded successfully.');
    expect(s3Requests).toHaveLength(2);
    expect(Object.fromEntries(s3Requests.map(({ body, note }) => [body, note]))).toEqual({
      first: 'Note for the first',
      'the second': 'Note for the second',
    });
    expect(new Set(signRequests.map(({ batchId }) => batchId)).size).toBe(1);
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
