// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { dawEngine } from '@/lib/daw/engine';
import { buildSequencerHits } from '@/lib/daw/engine/synths';
import { dspHost } from '@/lib/daw/host';
import { midiHost } from '@/lib/daw/midi';
import { isAllowedWebviewUrl, mountPluginWebview } from '@/lib/daw/plugins';
import { shortcutLabel } from '@/lib/daw/shortcuts';
import { DEFAULT_SEQUENCER_VOICES, useDawStore } from '@/lib/daw/store';
import { DEFAULT_FX, type DAWTrack, type Device } from '@/lib/daw/types';
import {
  inspectLocalWclapFile,
  probeWclapModule,
  wclapHost,
  type PluginManifest,
} from '@/lib/daw/wclap';
import { useDrumMusicalTyping, usePianoMusicalTyping } from '@/hooks/use-typing';
import { Drums } from '@/components/daw/toolbox/drums';
import { SynthVersionPills } from '@/components/daw/toolbox/shared';
import { DeviceEditor } from '@/components/daw/toolbox/devices';
import { LaneStage } from '@/components/daw/board/lane';
import { Commit } from '@/components/daw/editor/commit';
import { Header } from '@/components/daw/editor/header';
import { Palette } from '@/components/daw/editor/palette';

vi.mock('@/components/guide/owners', () => ({
  useGuideOwner: vi.fn(),
  prepareViews: vi.fn(),
}));

vi.mock('@/components/session/trigger', () => ({
  Session: () => null,
}));

vi.mock('@/components/auth/chip', () => ({
  AccountChip: () => null,
}));

vi.mock('@/hooks/use-session', () => ({
  useSession: () => ({
    refreshSession: vi.fn(),
    refreshCredits: vi.fn(),
  }),
}));

vi.mock('@/hooks/use-options', () => ({
  useOptions: () => ({ data: undefined }),
}));

/**
 * Encodes an unsigned LEB128 integer for real WebAssembly module construction.
 */
function uleb(value: number): number[] {
  const out: number[] = [];
  let v = value >>> 0;
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v !== 0) b |= 0x80;
    out.push(b);
  } while (v !== 0);
  return out;
}

function sleb(value: number): number[] {
  const out: number[] = [];
  let v = value | 0;
  let more = true;
  while (more) {
    let b = v & 0x7f;
    v >>= 7;
    if ((v === 0 && (b & 0x40) === 0) || (v === -1 && (b & 0x40) !== 0)) {
      more = false;
    } else {
      b |= 0x80;
    }
    out.push(b);
  }
  return out;
}

function section(id: number, body: number[]): number[] {
  return [id, ...uleb(body.length), ...body];
}

function encodeStr(s: string): number[] {
  const bytes = Array.from(new TextEncoder().encode(s));
  return [...uleb(bytes.length), ...bytes];
}

function cstrBytes(s: string): number[] {
  return [...Array.from(new TextEncoder().encode(s)), 0];
}

function u32le(v: number): number[] {
  return [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
}

/**
 * Builds a real, valid, self-contained CLAP 1.2.11 `.wasm` binary implementing
 * `clap.webview/3` (or legacy `'clap.webview'` for negative testing), with real
 * `get_uri` (+0) and `get_resource` (+4, streaming via `clap_ostream_t.write`).
 */
function buildRealWebviewWclapBytes(opts: {
  extId?: string;
  uri: string;
  resourceHtml?: string;
  resourceMime?: string;
}): Uint8Array {
  const extId = opts.extId ?? 'clap.webview/3';
  const uriStr = opts.uri;
  const htmlStr = opts.resourceHtml ?? '';
  const mimeStr = opts.resourceMime ?? 'text/html';

  // Memory layout (1 page = 64 KiB):
  // 0x0010: bump pointer (u32, initialized to 0x2000)
  // 0x0100: clap_entry (24 bytes)
  // 0x0140: clap_plugin_factory (16 bytes)
  // 0x0180: clap_plugin_descriptor (48 bytes)
  // 0x0200: clap_plugin (48 bytes)
  // 0x0260: clap_plugin_webview (12 bytes)
  // 0x0300+: static C strings & resource payload
  const mem = new Uint8Array(0x1200);
  const putU32 = (off: number, val: number) => {
    mem[off] = val & 0xff;
    mem[off + 1] = (val >>> 8) & 0xff;
    mem[off + 2] = (val >>> 16) & 0xff;
    mem[off + 3] = (val >>> 24) & 0xff;
  };
  let strCursor = 0x0300;
  const putCStr = (s: string): { ptr: number; len: number } => {
    const ptr = strCursor;
    const raw = cstrBytes(s);
    mem.set(raw, ptr);
    strCursor += raw.length;
    return { ptr, len: raw.length - 1 };
  };

  putU32(0x0010, 0x2000); // initial bump heap

  const idInfo = putCStr('test.webview.plugin');
  const nameInfo = putCStr('Test Webview');
  const vendorInfo = putCStr('TestVendor');
  const descInfo = putCStr('Webview test');
  const extInfo = putCStr(extId);
  const uriInfo = putCStr(uriStr);
  const htmlInfo = putCStr(htmlStr);
  const mimeInfo = putCStr(mimeStr);
  const featNullPtr = strCursor;
  putU32(featNullPtr, 0);

  // Table function indices (1..10):
  // 1: entry_init(i32)->i32
  // 2: entry_get_factory(i32)->i32
  // 3: fac_get_desc(i32,i32)->i32
  // 4: fac_create(i32,i32,i32)->i32
  // 5: plugin_init(i32)->i32
  // 6: plugin_destroy(i32)->void
  // 7: plugin_activate(i32,f64,i32,i32)->i32
  // 8: plugin_get_ext(i32,i32)->i32
  // 9: wv_get_uri(i32,i32,i32)->i32
  // 10: wv_get_resource(i32,i32,i32,i32,i32)->i32

  // clap_entry @ 0x0100
  putU32(0x0100 + 0, 1);
  putU32(0x0100 + 4, 2);
  putU32(0x0100 + 8, 11);
  putU32(0x0100 + 12, 1); // init
  putU32(0x0100 + 20, 2); // get_factory

  // clap_plugin_factory @ 0x0140
  putU32(0x0140 + 4, 3); // get_plugin_descriptor
  putU32(0x0140 + 8, 4); // create_plugin

  // clap_plugin_descriptor @ 0x0180
  putU32(0x0180 + 0, 1);
  putU32(0x0180 + 4, 2);
  putU32(0x0180 + 8, 11);
  putU32(0x0180 + 12, idInfo.ptr);
  putU32(0x0180 + 16, nameInfo.ptr);
  putU32(0x0180 + 20, vendorInfo.ptr);
  putU32(0x0180 + 36, descInfo.ptr);
  putU32(0x0180 + 40, featNullPtr);

  // clap_plugin @ 0x0200
  putU32(0x0200 + 0, 0x0180); // desc
  putU32(0x0200 + 8, 5); // init
  putU32(0x0200 + 12, 6); // destroy
  putU32(0x0200 + 16, 7); // activate
  putU32(0x0200 + 20, 6); // deactivate
  putU32(0x0200 + 40, 8); // get_extension

  // clap_plugin_webview @ 0x0260
  putU32(0x0260 + 0, 9); // get_uri
  putU32(0x0260 + 4, 10); // get_resource
  putU32(0x0260 + 8, 0); // receive

  // Types:
  // 0: (i32)->i32
  // 1: (i32)->()
  // 2: (i32,i32)->i32
  // 3: (i32,i32,i32)->i32
  // 4: (i32,f64,i32,i32)->i32
  // 5: (i32,i32,i32,i32,i32)->i32
  // 6: (i32,i32,i64)->i64 (clap_ostream_t.write)
  const types = [
    [0x60, 1, 0x7f, 1, 0x7f],
    [0x60, 1, 0x7f, 0],
    [0x60, 2, 0x7f, 0x7f, 1, 0x7f],
    [0x60, 3, 0x7f, 0x7f, 0x7f, 1, 0x7f],
    [0x60, 4, 0x7f, 0x7c, 0x7f, 0x7f, 1, 0x7f],
    [0x60, 5, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 1, 0x7f],
    [0x60, 3, 0x7f, 0x7f, 0x7e, 1, 0x7e],
  ];

  // Functions (0..11):
  // 0: malloc (type 0)
  // 1: free (type 1)
  // 2: entry_init (type 0) -> 1
  // 3: entry_get_factory (type 0) -> 0x0140
  // 4: fac_get_desc (type 2) -> 0x0180
  // 5: fac_create (type 3) -> 0x0200
  // 6: plugin_init (type 0) -> 1
  // 7: plugin_destroy (type 1) -> noop
  // 8: plugin_activate (type 4) -> 1
  // 9: plugin_get_ext (type 2) -> compare arg1 with extInfo.ptr; return 0x0260 or 0
  // 10: wv_get_uri (type 3) -> copy uriInfo to arg1 if cap > len, return len + 1 (or 0 if empty)
  // 11: wv_get_resource (type 5) -> copy mimeInfo to arg2, invoke ostream.write(arg4, htmlInfo.ptr, htmlInfo.len)
  const funcTypes = [0, 1, 0, 0, 2, 3, 0, 1, 4, 2, 3, 5];

  const body = (locals: number[], instrs: number[]): number[] => {
    const raw = [...locals, ...instrs, 0x0b];
    return [...uleb(raw.length), ...raw];
  };

  // fn 0: malloc(n): ptr = mem[0x10]; mem[0x10] = ptr + ((n + 7) & ~7); return ptr
  const fnMalloc = body(
    [1, 1, 0x7f], // 1 local i32 (idx 1 = ptr)
    [
      0x41, ...sleb(0x10), 0x28, 0x02, 0x00, 0x21, 1, // local.set 1 = i32.load(0x10)
      0x41, ...sleb(0x10),
      0x20, 1,
      0x20, 0, 0x41, ...sleb(7), 0x6a, 0x41, ...sleb(-8), 0x71,
      0x6a,
      0x36, 0x02, 0x00, // i32.store(0x10, ptr + aligned)
      0x20, 1,
    ],
  );

  // fn 1: free(p): noop
  const fnFree = body([0], []);

  // fn 2: entry_init -> 1
  const fnRet1 = body([0], [0x41, ...sleb(1)]);

  // fn 3: entry_get_factory -> 0x0140
  const fnGetFac = body([0], [0x41, ...sleb(0x0140)]);

  // fn 4: fac_get_desc -> 0x0180
  const fnGetDesc = body([0], [0x41, ...sleb(0x0180)]);

  // fn 5: fac_create -> 0x0200
  const fnCreate = body([0], [0x41, ...sleb(0x0200)]);

  // fn 6: plugin_init -> 1
  const fnPluginInit = body([0], [0x41, ...sleb(1)]);

  // fn 7: plugin_destroy -> noop
  const fnDestroy = body([0], []);

  // fn 8: plugin_activate -> 1
  const fnActivate = body([0], [0x41, ...sleb(1)]);

  // fn 9: plugin_get_ext(plugin, idPtr): byte-by-byte compare idPtr with extInfo.ptr (length extInfo.len + 1 incl NUL)
  // locals: 2 = i (i32)
  const fnGetExt = body(
    [1, 1, 0x7f],
    [
      0x02, 0x40, // block $mismatch
      0x03, 0x40, // loop $cmp
      // if i > extInfo.len -> return 0x0260
      0x20, 2, 0x41, ...sleb(extInfo.len), 0x4b, // i32.gt_u
      0x04, 0x40, // if
      0x41, ...sleb(0x0260), 0x0f, // return 0x0260
      0x0b,
      // if mem[idPtr + i] != mem[extInfo.ptr + i] -> br $mismatch
      0x20, 1, 0x20, 2, 0x6a, 0x2d, 0x00, 0x00,
      0x41, ...sleb(extInfo.ptr), 0x20, 2, 0x6a, 0x2d, 0x00, 0x00,
      0x47, // i32.ne
      0x0d, 1, // br_if $mismatch
      // i = i + 1; br $cmp
      0x20, 2, 0x41, 1, 0x6a, 0x21, 2,
      0x0c, 0, // br $cmp
      0x0b, // end loop
      0x0b, // end block
      0x41, 0, // return 0
    ],
  );

  // fn 10: wv_get_uri(plugin, uriBuf, cap):
  // If uriInfo.len === 0 -> return 0.
  // Else if cap > uriInfo.len -> copy uriInfo.len + 1 bytes to uriBuf, return uriInfo.len + 1.
  // Else -> return uriInfo.len + 1 (2-pass capacity query).
  const fnGetUri =
    uriInfo.len === 0
      ? body([0], [0x41, 0])
      : body(
          [1, 1, 0x7f], // local 3 = i
          [
            0x20, 2, 0x41, ...sleb(uriInfo.len), 0x4b, // if cap > uriInfo.len
            0x04, 0x40,
            0x03, 0x40, // loop
            0x20, 1, 0x20, 3, 0x6a, // dst = uriBuf + i
            0x41, ...sleb(uriInfo.ptr), 0x20, 3, 0x6a, 0x2d, 0x00, 0x00, // byte = mem[uriPtr + i]
            0x3a, 0x00, 0x00, // i32.store8
            0x20, 3, 0x41, 1, 0x6a, 0x22, 3, // i = i + 1
            0x41, ...sleb(uriInfo.len + 1), 0x49, // i < uriInfo.len + 1
            0x0d, 0, // br_if loop
            0x0b,
            0x0b,
            0x41, ...sleb(uriInfo.len + 1),
          ],
        );

  // fn 11: wv_get_resource(plugin, pathPtr, mimeBuf, mimeCap, ostreamPtr):
  // If htmlInfo.len === 0 -> return 0.
  // Copy mimeInfo (mimeInfo.len + 1 bytes) to mimeBuf, call_indirect ostream.write(ostreamPtr, htmlInfo.ptr, i64(htmlInfo.len)), return 1.
  const fnGetResource =
    htmlInfo.len === 0
      ? body([0], [0x41, 0])
      : body(
          [1, 1, 0x7f], // local 5 = i
          [
            0x03, 0x40, // loop copy mime
            0x20, 2, 0x20, 5, 0x6a,
            0x41, ...sleb(mimeInfo.ptr), 0x20, 5, 0x6a, 0x2d, 0x00, 0x00,
            0x3a, 0x00, 0x00,
            0x20, 5, 0x41, 1, 0x6a, 0x22, 5,
            0x41, ...sleb(mimeInfo.len + 1), 0x49,
            0x0d, 0,
            0x0b,
            // call_indirect type 6: (ostreamPtr, htmlInfo.ptr, i64(htmlInfo.len), tableIdx = i32.load(ostreamPtr + 4))
            0x20, 4,
            0x41, ...sleb(htmlInfo.ptr),
            0x42, ...sleb(htmlInfo.len),
            0x20, 4, 0x28, 0x02, 0x04, // i32.load offset=4
            0x11, 6, 0x00, // call_indirect type=6 table=0
            0x1a, // drop i64
            0x41, 1, // return 1
          ],
        );

  const bytes: number[] = [
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...section(1, [...uleb(types.length), ...types.flat()]),
    ...section(3, [...uleb(funcTypes.length), ...funcTypes]),
    // Table section: funcref min=16 (resizable)
    ...section(4, [1, 0x70, 0x00, ...uleb(16)]),
    // Memory section: min=1 page
    ...section(5, [1, 0x00, 1]),
    // Global section: clap_entry = const i32 0x0100
    ...section(6, [1, 0x7f, 0x00, 0x41, ...sleb(0x0100), 0x0b]),
    // Export section: memory, __indirect_function_table, clap_entry, malloc, free
    ...section(7, [
      5,
      ...encodeStr('memory'), 0x02, 0,
      ...encodeStr('__indirect_function_table'), 0x01, 0,
      ...encodeStr('clap_entry'), 0x03, 0,
      ...encodeStr('malloc'), 0x00, 0,
      ...encodeStr('free'), 0x00, 1,
    ]),
    // Element section: populate table indices 1..10 with functions 2..11
    ...section(9, [
      1,
      0x00, 0x41, 1, 0x0b, // table 0, offset 1
      ...uleb(10), 2, 3, 4, 5, 6, 7, 8, 9, 10, 11,
    ]),
    // Code section
    ...section(10, [
      ...uleb(12),
      ...fnMalloc,
      ...fnFree,
      ...fnRet1,
      ...fnGetFac,
      ...fnGetDesc,
      ...fnCreate,
      ...fnPluginInit,
      ...fnDestroy,
      ...fnActivate,
      ...fnGetExt,
      ...fnGetUri,
      ...fnGetResource,
    ]),
    // Data section: load mem at offset 0
    ...section(11, [
      1,
      0x00, 0x41, 0, 0x0b,
      ...uleb(mem.length),
      ...Array.from(mem),
    ]),
  ];
  return new Uint8Array(bytes);
}

function makeDrumStemTrack(overrides: Partial<DAWTrack> = {}): DAWTrack {
  const v1Voices = DEFAULT_SEQUENCER_VOICES.map((v) => ({
    ...v,
    steps: [...v.steps],
    velocity: [...v.velocity],
  }));
  v1Voices[0].steps[0] = true;
  return {
    id: 'stem-drums',
    name: 'Drums',
    type: 'stem',
    stemType: 'drums',
    color: '#ff9500',
    volume: 1,
    pan: 0,
    muted: false,
    solo: false,
    hasOriginalStem: true,
    originalUrl: 'https://example.test/drums-org.wav',
    fx: structuredClone(DEFAULT_FX),
    clips: [
      {
        id: 'clip-stem-drums',
        name: 'Drums',
        url: 'https://example.test/drums-org.wav',
        startTime: 0,
        duration: 60,
        offset: 0,
      },
    ],
    sequencerVoices: v1Voices,
    drumPattern: structuredClone(v1Voices),
    versions: [
      {
        id: 'ver-sequencer-1',
        versionNumber: 1,
        number: 1,
        createdAt: '2026-12-01T00:00:00Z',
        sequencerVoices: structuredClone(v1Voices),
      },
    ],
    activeVersionId: 'ver-sequencer-1',
    activeVersionTakeId: 'ver-sequencer-1',
    ...overrides,
  };
}

describe('Wave 3 UX — 1. Drums Bank B QWERTY, 16 Pads, MIDI GM & window.blur Cleanup', () => {
  beforeEach(() => {
    useDawStore.getState().resetDaw();
    vi.spyOn(dawEngine, 'init').mockResolvedValue(undefined);
    vi.spyOn(dawEngine, 'triggerDrum').mockResolvedValue(undefined);
    vi.spyOn(dawEngine, 'scheduleSequencer').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'scheduleTrack').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackMixer').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'clearTrackSources').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'loadClip').mockResolvedValue(undefined);
    vi.spyOn(dawEngine, 'updateTrackFx').mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    midiHost.connectStore(null);
    useDawStore.getState().resetDaw();
    vi.restoreAllMocks();
  });

  it('triggers all 16 voices cleanly across Bank A (1–4, Q–R) and Bank B (A–F, Z–V), updates keycaps/16 PADS, and records velocity consistently', () => {
    const triggerSpy = vi.spyOn(dawEngine, 'triggerDrum');
    const store = useDawStore.getState();
    store.initProject('sng-drums', 'Drums Test', 60, '');
    const drumTrack = store.addInstrumentTrack('drums');

    const { container } = render(<Drums inline />);

    // Open modal so footer hint + Bank A/B + 16 PADS are rendered
    fireEvent.click(container.querySelector('.wb-inst-cta')!);

    // Footer hint matches real 16-voice keymap (zero false 5/T)
    const hint = container.ownerDocument.querySelector('.sequencer-footer')?.textContent ?? '';
    expect(hint).toContain('1–4');
    expect(hint).toContain('Q–R');
    expect(hint).toContain('A–F');
    expect(hint).toContain('Z–V');
    expect(hint).not.toContain('Q–T');

    // Switch to Bank B and verify keycaps are A–F / Z–V (NOT repeated 1–4 / Q–R!)
    fireEvent.click(screen.getByRole('button', { name: /BANK B/i }));
    const keycaps = Array.from(container.ownerDocument.querySelectorAll('.sequencer-voice-badge-wrap kbd')).map(
      (k) => k.textContent,
    );
    expect(keycaps).toEqual(['A', 'S', 'D', 'F', 'Z', 'X', 'C', 'V']);

    // While on Bank B, pressing 'a' triggers voice 8 (Hi Tom 'ht'), NOT dropped at 8+8=16!
    fireEvent.keyDown(window, { key: 'a', code: 'KeyA' });
    expect(triggerSpy).toHaveBeenLastCalledWith(drumTrack.id, 'ht', expect.any(Number));
    // Recording writes step=true AND velocity (not blind toggle)
    let liveTrack = useDawStore.getState().tracks.find((t) => t.id === drumTrack.id)!;
    expect(liveTrack.drumPattern?.[8].steps[0]).toBe(true);
    expect(liveTrack.drumPattern?.[8].velocity[0]).toBeCloseTo(0.8, 2);

    // While still on Bank B, pressing 'v' triggers voice 15 (Perc 2 'sub')
    fireEvent.keyDown(window, { key: 'v', code: 'KeyV' });
    expect(triggerSpy).toHaveBeenLastCalledWith(drumTrack.id, 'sub', expect.any(Number));

    // Pressing '1' triggers voice 0 (Kick 'bd') and auto-syncs back to Bank A (NOT shifted to voice 8!)
    fireEvent.keyDown(window, { key: '1', code: 'Digit1' });
    expect(triggerSpy).toHaveBeenLastCalledWith(drumTrack.id, 'bd', expect.any(Number));
    const bankACaps = Array.from(container.ownerDocument.querySelectorAll('.sequencer-voice-badge-wrap kbd')).map(
      (k) => k.textContent,
    );
    expect(bankACaps).toEqual(['1', '2', '3', '4', 'Q', 'W', 'E', 'R']);

    // Switch to 16 PADS mode -> all 16 pads render keycaps and QWERTY highlights the hit pad
    fireEvent.click(screen.getByRole('button', { name: '16 PADS' }));
    const padBtns = Array.from(container.ownerDocument.querySelectorAll('.wb-drum-pad-16'));
    expect(padBtns.length).toBe(16);
    expect(padBtns.map((b) => b.querySelector('kbd')?.textContent)).toEqual([
      '1', '2', '3', '4', 'Q', 'W', 'E', 'R',
      'A', 'S', 'D', 'F', 'Z', 'X', 'C', 'V',
    ]);

    // Press 'f' (voice 11 Cowbell) in 16 PADS -> illuminates pad index 11 ('cb')
    fireEvent.keyDown(window, { key: 'f', code: 'KeyF' });
    expect(triggerSpy).toHaveBeenLastCalledWith(drumTrack.id, 'cb', expect.any(Number));
    expect(padBtns[11].className).toContain('is-hit');
  });

  it('prevents hardware MIDI double-trigger on Drums, maps secondary GM notes (40,43,44,47,50), and honors mute/volume on MIDI & step click', () => {
    const triggerSpy = vi.spyOn(dawEngine, 'triggerDrum');
    const pushSpy = vi.spyOn(dspHost, 'pushNote');
    const store = useDawStore.getState();
    store.initProject('sng-midi-drums', 'MIDI Drums', 60, '');
    const drumTrack = store.addInstrumentTrack('drums');
    useDawStore.setState({ selectedTrackId: drumTrack.id });

    midiHost.connectStore({
      getSelectedTrackId: () => drumTrack.id,
      getTrackInstrumentKind: () => 'drums',
    });

    const { container } = render(<Drums inline />);

    // Secondary GM note 40 (Electric Snare) -> voice 1 ('sd'), fired ONCE (zero dspHost.pushNote duplicate!)
    act(() => {
      midiHost.ingestMidi1Bytes(new Uint8Array([0x99, 40, 100]));
    });
    expect(pushSpy).not.toHaveBeenCalled();
    expect(triggerSpy).toHaveBeenCalledTimes(1);
    expect(triggerSpy).toHaveBeenLastCalledWith(drumTrack.id, 'sd', expect.any(Number));

    // Secondary GM notes 43 (Lo Tom), 44 (Cl Hat), 47 (Mid Tom), 50 (Hi Tom)
    act(() => {
      midiHost.ingestMidi1Bytes(new Uint8Array([0x99, 43, 100]));
      midiHost.ingestMidi1Bytes(new Uint8Array([0x99, 44, 100]));
      midiHost.ingestMidi1Bytes(new Uint8Array([0x99, 47, 100]));
      midiHost.ingestMidi1Bytes(new Uint8Array([0x99, 50, 100]));
    });
    expect(triggerSpy.mock.calls.slice(1).map((c) => c[1])).toEqual(['lt', 'ch', 'mt', 'ht']);
    expect(pushSpy).not.toHaveBeenCalled();

    // Mute voice 0 (Kick) & set voice 1 (Snare) volume to 0.4 -> MIDI and step click MUST honor both!
    const live = useDawStore.getState().tracks.find((t) => t.id === drumTrack.id)!;
    const base = (live.drumPattern ?? live.sequencerVoices ?? []).map((v, i) => ({
      ...v,
      muted: i === 0,
      volume: i === 1 ? 0.4 : 1,
    }));
    act(() => {
      useDawStore.setState((s) => ({
        tracks: s.tracks.map((t) =>
          t.id === drumTrack.id ? { ...t, drumPattern: base, sequencerVoices: base } : t,
        ),
      }));
    });

    triggerSpy.mockClear();
    act(() => {
      midiHost.ingestMidi1Bytes(new Uint8Array([0x99, 36, 120])); // Muted Kick -> 0 triggers
      midiHost.ingestMidi1Bytes(new Uint8Array([0x99, 38, 127])); // Snare @ vol 0.4 -> ~0.4
    });
    expect(triggerSpy).toHaveBeenCalledTimes(1);
    expect(triggerSpy.mock.calls[0][1]).toBe('sd');
    expect(triggerSpy.mock.calls[0][2]).toBeCloseTo(0.4, 2);

    // Step click on muted Kick step 5 -> does NOT trigger drum audio
    fireEvent.click(container.querySelector('.wb-inst-cta')!);
    triggerSpy.mockClear();
    fireEvent.click(screen.getByLabelText('KICK step 5'));
    expect(triggerSpy).not.toHaveBeenCalled();
  });

  it('activates target drum version when editing a drum stem currently on ORG so buildSequencerHits schedules real hits', () => {
    const drumStemOnOrg = makeDrumStemTrack({
      activeVersionId: undefined,
      activeVersionTakeId: 'ORG',
    });
    useDawStore.setState({
      songId: 'sng-org-edit',
      tracks: [drumStemOnOrg],
      selectedTrackId: drumStemOnOrg.id,
    });

    // While on ORG, buildSequencerHits returns []
    expect(buildSequencerHits(drumStemOnOrg, 120, 8)).toEqual([]);

    const { container } = render(<Drums track={drumStemOnOrg} inline />);
    fireEvent.click(container.querySelector('.wb-inst-cta')!);
    fireEvent.click(screen.getByLabelText('KICK step 5'));

    const updated = useDawStore.getState().tracks.find((t) => t.id === drumStemOnOrg.id)!;
    expect(updated.activeVersionId).toBe('ver-sequencer-1');
    expect(updated.activeVersionTakeId).toBe('ver-sequencer-1');
    expect(buildSequencerHits(updated, 120, 8).length).toBeGreaterThan(0);
  });

  it('clears heldVoices and heldPitches on window.blur so keys never stick after focus loss', () => {
    const { result: drumHook } = renderHook(() => {
      const [cursor, setCursor] = React.useState(0);
      return useDrumMusicalTyping({
        enabled: true,
        stepCursor: cursor,
        setStepCursor: setCursor,
        maxSteps: 16,
        recordEnabled: false,
        onTriggerVoice: () => {},
      });
    });

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }));
    });
    expect(drumHook.current.heldVoices.has(8)).toBe(true);

    act(() => {
      window.dispatchEvent(new Event('blur'));
    });
    expect(drumHook.current.heldVoices.size).toBe(0);

    const { result: pianoHook } = renderHook(() => {
      const [oct, setOct] = React.useState(3);
      const [vel, setVel] = React.useState(0.8);
      const [cursor, setCursor] = React.useState(0);
      return usePianoMusicalTyping({
        enabled: true,
        baseOctave: oct,
        setBaseOctave: setOct,
        velocity: vel,
        setVelocity: setVel,
        stepCursor: cursor,
        setStepCursor: setCursor,
        maxSteps: 16,
        stepSize: 1,
        onTriggerPitch: () => {},
        recordEnabled: false,
      });
    });

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }));
    });
    expect(pianoHook.current.heldPitches.has('C3')).toBe(true);

    act(() => {
      window.dispatchEvent(new Event('blur'));
    });
    expect(pianoHook.current.heldPitches.size).toBe(0);
  });
});

describe('Wave 3 UX — 2. ORG Pill, Synth Version #1↔#2 Sync & Board Lane Freeze/Unfreeze', () => {
  beforeEach(() => {
    useDawStore.getState().resetDaw();
    vi.spyOn(dawEngine, 'clearTrackSources').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'loadClip').mockResolvedValue(undefined);
    vi.spyOn(dawEngine, 'updateTrackFx').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackMixer').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'scheduleTrack').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncTrackClips').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackDevices').mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    useDawStore.getState().resetDaw();
    vi.restoreAllMocks();
  });

  it('switches a drum stem back to ORG via selectLaneVersion and materializes #1 when versions is empty', async () => {
    const drumStem = makeDrumStemTrack();
    useDawStore.setState({
      songId: 'sng-org',
      duration: 60,
      tracks: [drumStem],
      selectedTrackId: drumStem.id,
    });

    const onAfterSwitch = vi.fn();
    render(
      <SynthVersionPills
        track={drumStem}
        variant="instrument"
        label="Drums"
        showOriginal
        onAfterSwitch={onAfterSwitch}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'ORG' }));
    await act(async () => {
      await Promise.resolve();
    });

    const afterOrg = useDawStore.getState().tracks.find((t) => t.id === drumStem.id)!;
    expect(afterOrg.activeVersionId).toBeUndefined();
    expect(afterOrg.activeVersionTakeId).toBe('ORG');
    expect(onAfterSwitch).toHaveBeenCalledTimes(1);

    // Drum stem with empty versions: clicking #1 creates and activates version #1
    const emptyStem = makeDrumStemTrack({
      versions: [],
      activeVersionId: undefined,
      activeVersionTakeId: 'ORG',
    });
    useDawStore.setState({ tracks: [emptyStem] });
    cleanup();
    render(<SynthVersionPills track={emptyStem} variant="instrument" label="Drums" showOriginal />);
    fireEvent.click(screen.getByRole('button', { name: '#1' }));
    const afterV1 = useDawStore.getState().tracks.find((t) => t.id === emptyStem.id)!;
    expect(afterV1.versions?.length).toBe(1);
    expect(afterV1.activeVersionId).toBe(afterV1.versions?.[0].id);
  });

  it('keeps drumPattern & midiNotes in lockstep when switching versions #1 <-> #2', () => {
    const store = useDawStore.getState();
    store.initProject('sng-ver-sync', 'Versions', 60, '');
    const drums = store.addInstrumentTrack('drums');
    const v1Voices = DEFAULT_SEQUENCER_VOICES.map((v, i) => ({
      ...v,
      steps: v.steps.map((_, s) => i === 0 && s === 0),
    }));
    useDawStore.setState((s) => ({
      tracks: s.tracks.map((t) =>
        t.id === drums.id ? { ...t, sequencerVoices: v1Voices, drumPattern: structuredClone(v1Voices) } : t,
      ),
    }));
    const v2 = useDawStore.getState().addSynthVersion(drums.id);
    expect(v2).not.toBeNull();
    let live = useDawStore.getState().tracks.find((t) => t.id === drums.id)!;
    expect(live.drumPattern?.[0].steps[0]).toBe(false); // Fresh version #2

    const v1Id = live.versions![0].id;
    useDawStore.getState().selectSynthVersion(drums.id, v1Id);
    live = useDawStore.getState().tracks.find((t) => t.id === drums.id)!;
    expect(live.drumPattern?.[0].steps[0]).toBe(true); // Switched back to #1!
    expect(live.sequencerVoices?.[0].steps[0]).toBe(true);

    // Keys track: midiNotes & pianoRollNotes stay in lockstep across #1 <-> #2
    const keys = store.addInstrumentTrack('keys');
    const v1Notes = [{ id: 'n1', pitch: 'C4', midi: 60, startTime: 0, duration: 2, velocity: 0.85 }];
    useDawStore.setState((s) => ({
      tracks: s.tracks.map((t) =>
        t.id === keys.id ? { ...t, pianoRollNotes: v1Notes, midiNotes: structuredClone(v1Notes) } : t,
      ),
    }));
    const kv2 = useDawStore.getState().addSynthVersion(keys.id);
    expect(kv2).not.toBeNull();
    let liveKeys = useDawStore.getState().tracks.find((t) => t.id === keys.id)!;
    expect(liveKeys.midiNotes).toEqual([]);
    useDawStore.getState().selectSynthVersion(keys.id, liveKeys.versions![0].id);
    liveKeys = useDawStore.getState().tracks.find((t) => t.id === keys.id)!;
    expect(liveKeys.midiNotes?.length).toBe(1);
    expect(liveKeys.midiNotes?.[0].pitch).toBe('C4');
    expect(liveKeys.pianoRollNotes?.[0].pitch).toBe('C4');
  });

  it('shows ORG | #1 on a drum stem with 1 drum version, resets via selectLaneVersion(ORG), delegates Freeze/Unfreeze to store, and hides Notes overlay when frozen', async () => {
    const drumStem = makeDrumStemTrack();
    useDawStore.setState({
      songId: 'sng-lane',
      duration: 60,
      tracks: [drumStem],
      selectedTrackId: drumStem.id,
      takes: [],
    });

    const freezeSpy = vi.spyOn(useDawStore.getState(), 'freezeTrack').mockResolvedValue(true);
    const unfreezeSpy = vi.spyOn(useDawStore.getState(), 'unfreezeTrack').mockResolvedValue(true);

    const { container, rerender } = render(
      <LaneStage
        songId="sng-lane"
        trackItem={drumStem}
        selectedTrackId={drumStem.id}
        laneTracks={[drumStem]}
        playingTakeId={null}
        totalDuration={60}
        viewStart={0}
        viewEnd={60}
        isManualSelection={false}
        spectralMode="wave"
        automationLane={null}
        clipDrag={null}
        onViewportChange={() => {}}
        onClipDragChange={() => {}}
        onClearActiveExtracted={() => {}}
      />,
    );

    // 1. ORG | #1 visible on drum stem with 1 version and 0 layer takes
    expect(screen.getByRole('button', { name: 'ORG' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '#1' })).toBeTruthy();
    // Notes overlay visible while unfrozen
    expect(container.querySelector('.c1-notes-overlay')).not.toBeNull();

    // 2. Reset Track micro-button routes to selectLaneVersion(..., 'ORG')
    fireEvent.click(screen.getByRole('button', { name: 'Reset Drums' }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(useDawStore.getState().tracks.find((t) => t.id === drumStem.id)?.activeVersionId).toBeUndefined();

    // 3. Freeze button delegates to canonical store.freezeTrack
    fireEvent.click(screen.getByRole('button', { name: 'Freeze Drums' }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(freezeSpy).toHaveBeenCalledWith(drumStem.id);

    // 4. Frozen track hides <Notes> overlay and delegates Unfreeze to store.unfreezeTrack
    const frozenStem: DAWTrack = {
      ...drumStem,
      frozen: { clips: [], devices: [] },
    };
    useDawStore.setState({ tracks: [frozenStem] });
    rerender(
      <LaneStage
        songId="sng-lane"
        trackItem={frozenStem}
        selectedTrackId={frozenStem.id}
        laneTracks={[frozenStem]}
        playingTakeId={null}
        totalDuration={60}
        viewStart={0}
        viewEnd={60}
        isManualSelection={false}
        spectralMode="wave"
        automationLane={null}
        clipDrag={null}
        onViewportChange={() => {}}
        onClipDragChange={() => {}}
        onClearActiveExtracted={() => {}}
      />,
    );
    expect(container.querySelector('.c1-notes-overlay')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Unfreeze Drums' }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(unfreezeSpy).toHaveBeenCalledWith(frozenStem.id);
  });
});

describe('Wave 3 UX — 3. WCLAP clap.webview/3 Probe, Binary Bridge & Strict Empty-Iframe Removal', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('rejects empty HTML / disallowed URLs in mountPluginWebview (zero empty fallback iframe) and allows data:text/html with binary ArrayBuffer bridge', () => {
    expect(isAllowedWebviewUrl('https://plugin.example/ui')).toBe(true);
    expect(isAllowedWebviewUrl('blob:https://app.example/123')).toBe(true);
    expect(isAllowedWebviewUrl('data:text/html,<h1>Hi</h1>')).toBe(true);
    expect(isAllowedWebviewUrl('data:text/html;charset=utf-8;base64,PGgxPkhpPC9oMT4=')).toBe(true);
    expect(isAllowedWebviewUrl('data:text/javascript,alert(1)')).toBe(false);
    expect(isAllowedWebviewUrl('http://insecure.example/ui')).toBe(false);
    expect(isAllowedWebviewUrl('javascript:alert(1)')).toBe(false);
    expect(isAllowedWebviewUrl('/relative/path.html')).toBe(false);
    expect(isAllowedWebviewUrl('   ')).toBe(false);

    const container = document.createElement('div');
    document.body.appendChild(container);

    // Must throw and NOT attach an empty iframe!
    expect(() =>
      mountPluginWebview({
        container,
        instanceId: 'empty-wv',
        html: '   ',
        url: undefined,
      }),
    ).toThrow();
    expect(container.querySelector('iframe')).toBeNull();

    // Valid data:text/html URI mounts cleanly and forwards binary ArrayBuffer messages
    const inboundBinary: Uint8Array[] = [];
    const bridge = mountPluginWebview({
      container,
      instanceId: 'data-wv',
      url: 'data:text/html,<div>Live UI</div>',
      onBinaryMessage: (ab) => inboundBinary.push(new Uint8Array(ab)),
    });
    expect(bridge.sandbox).toBe('allow-scripts');
    expect(bridge.iframe.src).toContain('data:text/html');

    const payload = new Uint8Array([0xca, 0xfe, 0xba, 0xbe]);
    window.dispatchEvent(
      new MessageEvent('message', {
        data: payload.buffer,
        source: bridge.iframe.contentWindow,
      }),
    );
    expect(inboundBinary.length).toBe(1);
    expect(Array.from(inboundBinary[0])).toEqual([0xca, 0xfe, 0xba, 0xbe]);

    bridge.dispose();
    container.remove();
  });

  it('probes official clap.webview/3 get_uri (direct data: URI + relative get_resource HTML) and rejects empty or unversioned clap.webview', async () => {
    // 1. Direct data:text/html URI via clap.webview/3
    const directWasm = buildRealWebviewWclapBytes({
      extId: 'clap.webview/3',
      uri: 'data:text/html,<div>Direct UI</div>',
    });
    const directProbe = await probeWclapModule(directWasm);
    expect(directProbe.capabilities.webview).toBe(true);
    expect(directProbe.webviewUri).toBe('data:text/html,<div>Direct UI</div>');

    const directFile = new File([directWasm.slice().buffer], 'direct.wclap');
    const directManifest = await inspectLocalWclapFile(directFile);
    expect(directManifest.uiMode).toBe('webview');
    expect(directManifest.uiUrl).toBe('data:text/html,<div>Direct UI</div>');

    // 2. Relative URI + get_resource streaming HTML via clap_ostream_t
    const relWasm = buildRealWebviewWclapBytes({
      extId: 'clap.webview/3',
      uri: '/ui/index.html',
      resourceHtml: '<html><body><button>Drive</button></body></html>',
      resourceMime: 'text/html; charset=utf-8',
    });
    const relProbe = await probeWclapModule(relWasm);
    expect(relProbe.capabilities.webview).toBe(true);
    expect(relProbe.webviewUri).toBe('/ui/index.html');
    expect(relProbe.webviewHtml).toBe('<html><body><button>Drive</button></body></html>');

    const relFile = new File([relWasm.slice().buffer], 'rel.wclap');
    const relManifest = await inspectLocalWclapFile(relFile);
    expect(relManifest.uiMode).toBe('webview');
    expect(relManifest.webviewHtml).toBe('<html><body><button>Drive</button></body></html>');

    // 3. clap.webview/3 returning empty URI -> capabilities.webview MUST be false, uiMode offscreen-canvas
    const emptyWasm = buildRealWebviewWclapBytes({
      extId: 'clap.webview/3',
      uri: '',
    });
    const emptyProbe = await probeWclapModule(emptyWasm);
    expect(emptyProbe.capabilities.webview).toBe(false);
    const emptyManifest = await inspectLocalWclapFile(new File([emptyWasm.slice().buffer], 'empty.wclap'));
    expect(emptyManifest.uiMode).toBe('offscreen-canvas');

    // 4. Legacy unversioned 'clap.webview' is NOT queried
    const legacyWasm = buildRealWebviewWclapBytes({
      extId: 'clap.webview',
      uri: 'data:text/html,<div>Legacy</div>',
    });
    const legacyProbe = await probeWclapModule(legacyWasm);
    expect(legacyProbe.capabilities.webview).toBe(false);
  });

  it('strictly gates VIEW button in DeviceEditor on non-empty webviewHtml/uiUrl and bridges binary clap.webview/3 messages when real HTML exists', async () => {
    const emptyManifest: PluginManifest = {
      id: 'local.empty-wv',
      name: 'Empty WV',
      vendor: 'Test',
      license: 'User Binary',
      category: 'custom',
      format: 'wclap',
      summary: 'No HTML',
      uiMode: 'webview',
      params: [],
    };
    const realManifest: PluginManifest = {
      id: 'local.real-wv',
      name: 'Real WV',
      vendor: 'Test',
      license: 'User Binary',
      category: 'custom',
      format: 'wclap',
      summary: 'Has HTML',
      uiMode: 'webview',
      webviewHtml: '<div>Real CLAP Webview</div>',
      params: [],
    };
    const emptyDevice: Device = {
      id: 'dev-wv-empty',
      kind: 'wclap',
      pluginId: emptyManifest.id,
      name: emptyManifest.name,
      enabled: true,
      bypassed: false,
      params: {},
    };
    const realDevice: Device = {
      id: 'dev-wv-real',
      kind: 'wclap',
      pluginId: realManifest.id,
      name: realManifest.name,
      enabled: true,
      bypassed: false,
      params: {},
    };
    const track: DAWTrack = {
      id: 'trk-wv',
      name: 'Synth',
      type: 'pianoroll',
      color: '#00ff41',
      volume: 1,
      pan: 0,
      muted: false,
      solo: false,
      fx: structuredClone(DEFAULT_FX),
      clips: [],
      devices: [emptyDevice, realDevice],
    };

    const baseCaps = {
      clapVersion: [1, 2, 11] as [number, number, number],
      params: false,
      latency: false,
      audioPorts: false,
      notePorts: false,
      state: false,
      transport: true,
      isInstrument: false,
      webview: false,
    };

    vi.spyOn(wclapHost, 'getInstance').mockImplementation((id) => {
      if (id === emptyDevice.id) {
        return {
          instanceId: emptyDevice.id,
          trackId: track.id,
          slotId: emptyDevice.id,
          manifest: emptyManifest,
          params: new Map(),
          latencySamples: 0,
          tailSamples: 0,
          sidechain: false,
          capabilities: baseCaps,
          notePorts: { inputs: [], outputs: [] },
          ready: true,
        };
      }
      if (id === realDevice.id) {
        return {
          instanceId: realDevice.id,
          trackId: track.id,
          slotId: realDevice.id,
          manifest: realManifest,
          params: new Map(),
          latencySamples: 0,
          tailSamples: 0,
          sidechain: false,
          capabilities: { ...baseCaps, webview: true },
          notePorts: { inputs: [], outputs: [] },
          ready: true,
        };
      }
      return undefined;
    });
    vi.spyOn(wclapHost, 'mountUiCanvas').mockReturnValue(() => {});
    vi.spyOn(wclapHost, 'subscribeInstanceTelemetry').mockReturnValue(() => {});
    const recvSpy = vi.spyOn(dspHost, 'sendWclapWebviewReceive').mockResolvedValue(true);

    useDawStore.setState({
      tracks: [track],
      selectedTrackId: track.id,
    });

    const fetchOrig = globalThis.fetch;
    globalThis.fetch = vi.fn().mockImplementation(async () =>
      new Response(JSON.stringify({ version: '0.4.1', plugins: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    ) as unknown as typeof fetch;

    try {
      // 1. Empty uiMode="webview" (no HTML, no URL) -> NO VIEW/SCOPE button and NO iframe!
      const { container, rerender } = render(
        <DeviceEditor
          track={track}
          device={emptyDevice}
          onUpdateDevice={() => {}}
          onUpdateParams={() => {}}
        />,
      );
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(screen.queryByRole('button', { name: 'VIEW' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'SCOPE' })).toBeNull();
      expect(container.querySelector('iframe')).toBeNull();

      // 2. Real non-empty webviewHtml -> mounts sandboxed iframe and bridges binary ArrayBuffer to dspHost!
      rerender(
        <DeviceEditor
          track={track}
          device={realDevice}
          onUpdateDevice={() => {}}
          onUpdateParams={() => {}}
        />,
      );
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(screen.getByRole('button', { name: 'SCOPE' })).toBeTruthy();
      const iframe = container.querySelector('iframe');
      expect(iframe).not.toBeNull();
      expect(iframe?.getAttribute('sandbox')).toBe('allow-scripts');

      const bin = new Uint8Array([1, 2, 3, 4]);
      window.dispatchEvent(
        new MessageEvent('message', {
          data: bin.buffer,
          source: iframe?.contentWindow,
        }),
      );
      expect(recvSpy).toHaveBeenCalledWith(track.id, realDevice.id, bin.buffer);
    } finally {
      globalThis.fetch = fetchOrig;
    }
  });
});

describe('Wave 3 UX — 4. Commit Label, Header Platform Shortcut & Time Signature meterMap[0] Sync', () => {
  beforeEach(() => {
    useDawStore.getState().resetDaw();
    vi.spyOn(dawEngine, 'setMeterMap').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'setTimeSignature').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'setBpm').mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    useDawStore.getState().resetDaw();
    vi.restoreAllMocks();
  });

  it('displays SAVE (Cmd/Ctrl+Enter) on Commit modal matching its actual Cmd/Ctrl+Enter shortcut', () => {
    render(
      <Commit
        isOpen
        onClose={() => {}}
        songId="sng-commit"
        message="Locked chorus"
        onMessageChange={() => {}}
        onSaved={async () => {}}
      />,
    );
    expect(screen.getByRole('button', { name: `SAVE (${shortcutLabel('Enter')})` })).toBeTruthy();
  });

  it('renders platform-aware shortcutLabel("K") in Header and syncs meterMap[0] when changing meter in Header and Palette', () => {
    const store = useDawStore.getState();
    store.initProject('sng-meter', 'Meter Test', 60, '');

    render(
      <Header
        songTitle="Meter Test"
        bpm={120}
        onBpmChange={() => {}}
        onTogglePlay={() => {}}
        onSeekZero={() => {}}
        onUndo={() => {}}
        onRedo={() => {}}
        onOpenCommit={() => {}}
        onOpenHistory={() => {}}
        onOpenExport={() => {}}
        onOpenShortcuts={() => {}}
        onOpenPalette={() => {}}
      />,
    );

    const paletteBtn = screen.getByRole('button', { name: 'Open command palette' });
    expect(paletteBtn.textContent).toBe(shortcutLabel('K'));

    // Palette Time Signature command updates BOTH timeSignature AND meterMap[0]
    render(
      <Palette
        isOpen
        onClose={() => {}}
        songDuration={60}
        onTogglePlay={() => {}}
        onUndo={() => {}}
        onRedo={() => {}}
        onOpenExport={() => {}}
        onOpenCommit={() => {}}
        onOpenHistory={() => {}}
        onOpenShortcuts={() => {}}
        onSetActiveTool={() => {}}
        onSetTask={() => {}}
      />,
    );

    const searchInput = screen.getByLabelText('Search studio commands');
    fireEvent.change(searchInput, { target: { value: 'Time Signature: 3/4' } });
    fireEvent.click(screen.getByText('Time Signature: 3/4'));

    const st = useDawStore.getState();
    expect(st.timeSignature).toEqual([3, 4]);
    expect(st.meterMap[0]).toMatchObject({ bar: 0, num: 3, den: 4 });
  });
});
