//! Spec-accurate CLAP 1.2 C-ABI (`wasm32` / native `#[repr(C)]`) definitions and
//! safe zero-allocation plugin export helper for genuine `.wclap` WebAssembly plugins.

use core::ffi::{c_char, c_void};
use core::ptr;

pub const CLAP_VERSION_MAJOR: u32 = 1;
pub const CLAP_VERSION_MINOR: u32 = 2;
pub const CLAP_VERSION_REVISION: u32 = 2;

pub const CLAP_PROCESS_CONTINUE: i32 = 1;
pub const CLAP_CORE_EVENT_SPACE_ID: u16 = 0;
pub const CLAP_EVENT_PARAM_VALUE: u16 = 5;
pub const CLAP_PARAM_IS_AUTOMATABLE: u32 = 1 << 1;
pub const CLAP_AUDIO_PORT_IS_MAIN: u32 = 1 << 0;

#[repr(C)]
#[derive(Clone, Copy)]
pub struct ClapVersion {
    pub major: u32,
    pub minor: u32,
    pub revision: u32,
}

pub const CLAP_VERSION: ClapVersion = ClapVersion {
    major: CLAP_VERSION_MAJOR,
    minor: CLAP_VERSION_MINOR,
    revision: CLAP_VERSION_REVISION,
};

#[repr(C)]
pub struct ClapHost {
    pub clap_version: ClapVersion,
    pub host_data: *mut c_void,
    pub name: *const c_char,
    pub vendor: *const c_char,
    pub url: *const c_char,
    pub version: *const c_char,
    pub get_extension: Option<unsafe extern "C" fn(host: *const ClapHost, extension_id: *const c_char) -> *const c_void>,
    pub request_restart: Option<unsafe extern "C" fn(host: *const ClapHost)>,
    pub request_process: Option<unsafe extern "C" fn(host: *const ClapHost)>,
    pub request_callback: Option<unsafe extern "C" fn(host: *const ClapHost)>,
}

#[repr(C)]
pub struct ClapPluginDescriptor {
    pub clap_version: ClapVersion,
    pub id: *const c_char,
    pub name: *const c_char,
    pub vendor: *const c_char,
    pub url: *const c_char,
    pub manual_url: *const c_char,
    pub support_url: *const c_char,
    pub version: *const c_char,
    pub description: *const c_char,
    pub features: *const *const c_char,
}
unsafe impl Sync for ClapPluginDescriptor {}

#[repr(C)]
pub struct ClapEventHeader {
    pub size: u32,
    pub time: u32,
    pub space_id: u16,
    pub event_type: u16,
    pub flags: u32,
}

#[repr(C)]
pub struct ClapEventParamValue {
    pub header: ClapEventHeader,
    pub param_id: u32,
    pub cookie: *mut c_void,
    pub note_id: i32,
    pub port_index: i16,
    pub channel: i16,
    pub key: i16,
    pub value: f64,
}

#[repr(C)]
pub struct ClapInputEvents {
    pub ctx: *mut c_void,
    pub size: Option<unsafe extern "C" fn(list: *const ClapInputEvents) -> u32>,
    pub get: Option<unsafe extern "C" fn(list: *const ClapInputEvents, index: u32) -> *const ClapEventHeader>,
}

#[repr(C)]
pub struct ClapOutputEvents {
    pub ctx: *mut c_void,
    pub try_push: Option<unsafe extern "C" fn(list: *const ClapOutputEvents, event: *const ClapEventHeader) -> bool>,
}

#[repr(C)]
pub struct ClapAudioBuffer {
    pub data32: *mut *mut f32,
    pub data64: *mut *mut f64,
    pub channel_count: u32,
    pub latency: u32,
    pub constant_mask: u64,
}

#[repr(C)]
pub struct ClapProcess {
    pub steady_time: i64,
    pub frames_count: u32,
    pub transport: *const c_void,
    pub audio_inputs: *const ClapAudioBuffer,
    pub audio_outputs: *mut ClapAudioBuffer,
    pub audio_inputs_count: u32,
    pub audio_outputs_count: u32,
    pub in_events: *const ClapInputEvents,
    pub out_events: *const ClapOutputEvents,
}

#[repr(C)]
pub struct ClapParamInfo {
    pub id: u32,
    pub flags: u32,
    pub cookie: *mut c_void,
    pub name: [u8; 256],
    pub module: [u8; 1024],
    pub min_value: f64,
    pub max_value: f64,
    pub default_value: f64,
}

#[repr(C)]
pub struct ClapAudioPortInfo {
    pub id: u32,
    pub name: [u8; 256],
    pub flags: u32,
    pub channel_count: u32,
    pub port_type: *const c_char,
    pub in_place_pair: u32,
}

#[repr(C)]
pub struct ClapPluginParams {
    pub count: unsafe extern "C" fn(plugin: *const ClapPlugin) -> u32,
    pub get_info: unsafe extern "C" fn(plugin: *const ClapPlugin, param_index: u32, param_info: *mut ClapParamInfo) -> bool,
    pub get_value: unsafe extern "C" fn(plugin: *const ClapPlugin, param_id: u32, out_value: *mut f64) -> bool,
    pub value_to_text: unsafe extern "C" fn(plugin: *const ClapPlugin, param_id: u32, value: f64, out_buf: *mut c_char, out_cap: u32) -> bool,
    pub text_to_value: unsafe extern "C" fn(plugin: *const ClapPlugin, param_id: u32, text: *const c_char, out_value: *mut f64) -> bool,
    pub flush: unsafe extern "C" fn(plugin: *const ClapPlugin, in_ev: *const ClapInputEvents, out_ev: *const ClapOutputEvents),
}
unsafe impl Sync for ClapPluginParams {}

#[repr(C)]
pub struct ClapPluginLatency {
    pub get: unsafe extern "C" fn(plugin: *const ClapPlugin) -> u32,
}
unsafe impl Sync for ClapPluginLatency {}

#[repr(C)]
pub struct ClapPluginAudioPorts {
    pub count: unsafe extern "C" fn(plugin: *const ClapPlugin, is_input: bool) -> u32,
    pub get: unsafe extern "C" fn(plugin: *const ClapPlugin, index: u32, is_input: bool, info: *mut ClapAudioPortInfo) -> bool,
}
unsafe impl Sync for ClapPluginAudioPorts {}

#[repr(C)]
pub struct ClapPlugin {
    pub desc: *const ClapPluginDescriptor,
    pub plugin_data: *mut c_void,
    pub init: unsafe extern "C" fn(plugin: *const ClapPlugin) -> bool,
    pub destroy: unsafe extern "C" fn(plugin: *const ClapPlugin),
    pub activate: unsafe extern "C" fn(plugin: *const ClapPlugin, sample_rate: f64, min_frames: u32, max_frames: u32) -> bool,
    pub deactivate: unsafe extern "C" fn(plugin: *const ClapPlugin),
    pub start_processing: unsafe extern "C" fn(plugin: *const ClapPlugin) -> bool,
    pub stop_processing: unsafe extern "C" fn(plugin: *const ClapPlugin),
    pub reset: unsafe extern "C" fn(plugin: *const ClapPlugin),
    pub process: unsafe extern "C" fn(plugin: *const ClapPlugin, process: *const ClapProcess) -> i32,
    pub get_extension: unsafe extern "C" fn(plugin: *const ClapPlugin, id: *const c_char) -> *const c_void,
    pub on_main_thread: unsafe extern "C" fn(plugin: *const ClapPlugin),
}
unsafe impl Sync for ClapPlugin {}

#[repr(C)]
pub struct ClapPluginFactory {
    pub get_plugin_count: unsafe extern "C" fn(factory: *const ClapPluginFactory) -> u32,
    pub get_plugin_descriptor: unsafe extern "C" fn(factory: *const ClapPluginFactory, index: u32) -> *const ClapPluginDescriptor,
    pub create_plugin: unsafe extern "C" fn(factory: *const ClapPluginFactory, host: *const ClapHost, plugin_id: *const c_char) -> *const ClapPlugin,
}
unsafe impl Sync for ClapPluginFactory {}

#[repr(C)]
pub struct ClapPluginEntry {
    pub clap_version: ClapVersion,
    pub init: unsafe extern "C" fn(plugin_path: *const c_char) -> bool,
    pub deinit: unsafe extern "C" fn(),
    pub get_factory: unsafe extern "C" fn(factory_id: *const c_char) -> *const c_void,
}
unsafe impl Sync for ClapPluginEntry {}

pub struct ParamSpec {
    pub id: u32,
    pub name: &'static str,
    pub min: f64,
    pub max: f64,
    pub default: f64,
}

/// Trait implemented by every first-party MIT CLAP 1.2 plugin.
pub trait ClapDsp: Sized {
    fn descriptor() -> &'static ClapPluginDescriptor;
    fn params() -> &'static [ParamSpec];
    fn new(sample_rate: f64) -> Self;
    fn activate(&mut self, sample_rate: f64);
    fn reset(&mut self);
    fn set_param(&mut self, id: u32, value: f64);
    fn get_param(&self, id: u32) -> f64;
    fn latency_samples(&self) -> u32 {
        0
    }
    fn process_stereo(&mut self, in_l: &[f32], in_r: &[f32], out_l: &mut [f32], out_r: &mut [f32]);
}

pub unsafe fn cstr_eq(ptr: *const c_char, expected: &[u8]) -> bool {
    if ptr.is_null() {
        return false;
    }
    for (i, &b) in expected.iter().enumerate() {
        let ch = *ptr.add(i) as u8;
        if ch != b {
            return false;
        }
    }
    *ptr.add(expected.len()) == 0
}

pub fn copy_str_to_buf(src: &str, dst: &mut [u8]) {
    dst.fill(0);
    let bytes = src.as_bytes();
    let n = bytes.len().min(dst.len().saturating_sub(1));
    dst[..n].copy_from_slice(&bytes[..n]);
}

pub unsafe fn drain_param_events<P: ClapDsp>(dsp: &mut P, in_events: *const ClapInputEvents) {
    if in_events.is_null() {
        return;
    }
    let list = &*in_events;
    let (Some(size_fn), Some(get_fn)) = (list.size, list.get) else {
        return;
    };
    let count = size_fn(in_events);
    for i in 0..count {
        let hdr = get_fn(in_events, i);
        if hdr.is_null() {
            continue;
        }
        let h = &*hdr;
        if h.space_id == CLAP_CORE_EVENT_SPACE_ID && h.event_type == CLAP_EVENT_PARAM_VALUE {
            let ev = &*(hdr as *const ClapEventParamValue);
            if ev.value.is_finite() {
                dsp.set_param(ev.param_id, ev.value);
            }
        }
    }
}

/// Safe aligned host memory allocator exported as `malloc` / `free` for WCLAP hosts.
pub unsafe fn alloc_bytes(size: usize) -> *mut u8 {
    let total = size.max(1) + 8;
    let layout = match std::alloc::Layout::from_size_align(total, 8) {
        Ok(l) => l,
        Err(_) => return ptr::null_mut(),
    };
    let raw = std::alloc::alloc_zeroed(layout);
    if raw.is_null() {
        return ptr::null_mut();
    }
    *(raw as *mut usize) = total;
    raw.add(8)
}

pub unsafe fn free_bytes(ptr: *mut u8) {
    if ptr.is_null() {
        return;
    }
    let raw = ptr.sub(8);
    let total = *(raw as *mut usize);
    if total >= 8 {
        if let Ok(layout) = std::alloc::Layout::from_size_align(total, 8) {
            std::alloc::dealloc(raw, layout);
        }
    }
}

/// Macro that exports a complete, spec-valid CLAP 1.2 C-ABI (`clap_entry`, `malloc`, `free`)
/// for any Rust type implementing `ClapDsp`.
#[macro_export]
macro_rules! export_clap_plugin {
    ($ty:ty) => {
        struct PluginBox {
            plugin: $crate::ClapPlugin,
            dsp: $ty,
        }

        static STEREO_PORT_TYPE: &[u8] = b"stereo\0";
        static MAIN_PORT_NAME: &str = "Main Stereo";

        unsafe extern "C" fn p_init(_plugin: *const $crate::ClapPlugin) -> bool {
            true
        }

        unsafe extern "C" fn p_destroy(plugin: *const $crate::ClapPlugin) {
            if plugin.is_null() {
                return;
            }
            let data = (*plugin).plugin_data as *mut PluginBox;
            if !data.is_null() {
                drop(Box::from_raw(data));
            }
        }

        unsafe extern "C" fn p_activate(
            plugin: *const $crate::ClapPlugin,
            sample_rate: f64,
            _min_frames: u32,
            _max_frames: u32,
        ) -> bool {
            let b = &mut *((*plugin).plugin_data as *mut PluginBox);
            b.dsp.activate(sample_rate);
            true
        }

        unsafe extern "C" fn p_deactivate(_plugin: *const $crate::ClapPlugin) {}

        unsafe extern "C" fn p_start(_plugin: *const $crate::ClapPlugin) -> bool {
            true
        }

        unsafe extern "C" fn p_stop(_plugin: *const $crate::ClapPlugin) {}

        unsafe extern "C" fn p_reset(plugin: *const $crate::ClapPlugin) {
            let b = &mut *((*plugin).plugin_data as *mut PluginBox);
            b.dsp.reset();
        }

        unsafe extern "C" fn p_process(
            plugin: *const $crate::ClapPlugin,
            process: *const $crate::ClapProcess,
        ) -> i32 {
            if plugin.is_null() || process.is_null() {
                return $crate::CLAP_PROCESS_CONTINUE;
            }
            let b = &mut *((*plugin).plugin_data as *mut PluginBox);
            let pr = &*process;
            $crate::drain_param_events(&mut b.dsp, pr.in_events);

            let n = pr.frames_count as usize;
            if n == 0 || pr.audio_inputs_count == 0 || pr.audio_outputs_count == 0 {
                return $crate::CLAP_PROCESS_CONTINUE;
            }
            let in_buf = &*pr.audio_inputs;
            let out_buf = &*pr.audio_outputs;
            if in_buf.data32.is_null()
                || out_buf.data32.is_null()
                || in_buf.channel_count < 2
                || out_buf.channel_count < 2
            {
                return $crate::CLAP_PROCESS_CONTINUE;
            }
            let in_l_ptr = *in_buf.data32;
            let in_r_ptr = *in_buf.data32.add(1);
            let out_l_ptr = *out_buf.data32;
            let out_r_ptr = *out_buf.data32.add(1);
            if in_l_ptr.is_null() || in_r_ptr.is_null() || out_l_ptr.is_null() || out_r_ptr.is_null() {
                return $crate::CLAP_PROCESS_CONTINUE;
            }

            let in_l = core::slice::from_raw_parts(in_l_ptr, n);
            let in_r = core::slice::from_raw_parts(in_r_ptr, n);
            let out_l = core::slice::from_raw_parts_mut(out_l_ptr, n);
            let out_r = core::slice::from_raw_parts_mut(out_r_ptr, n);
            b.dsp.process_stereo(in_l, in_r, out_l, out_r);
            $crate::CLAP_PROCESS_CONTINUE
        }

        unsafe extern "C" fn ext_params_count(_plugin: *const $crate::ClapPlugin) -> u32 {
            <$ty as $crate::ClapDsp>::params().len() as u32
        }

        unsafe extern "C" fn ext_params_get_info(
            _plugin: *const $crate::ClapPlugin,
            index: u32,
            info: *mut $crate::ClapParamInfo,
        ) -> bool {
            let specs = <$ty as $crate::ClapDsp>::params();
            let Some(spec) = specs.get(index as usize) else {
                return false;
            };
            if info.is_null() {
                return false;
            }
            let out = &mut *info;
            out.id = spec.id;
            out.flags = $crate::CLAP_PARAM_IS_AUTOMATABLE;
            out.cookie = core::ptr::null_mut();
            $crate::copy_str_to_buf(spec.name, &mut out.name);
            out.module.fill(0);
            out.min_value = spec.min;
            out.max_value = spec.max;
            out.default_value = spec.default;
            true
        }

        unsafe extern "C" fn ext_params_get_value(
            plugin: *const $crate::ClapPlugin,
            param_id: u32,
            out_value: *mut f64,
        ) -> bool {
            if plugin.is_null() || out_value.is_null() {
                return false;
            }
            let b = &*((*plugin).plugin_data as *const PluginBox);
            *out_value = b.dsp.get_param(param_id);
            true
        }

        unsafe extern "C" fn ext_params_val_to_text(
            _plugin: *const $crate::ClapPlugin,
            _param_id: u32,
            _value: f64,
            _out_buf: *mut core::ffi::c_char,
            _out_cap: u32,
        ) -> bool {
            false
        }

        unsafe extern "C" fn ext_params_text_to_val(
            _plugin: *const $crate::ClapPlugin,
            _param_id: u32,
            _text: *const core::ffi::c_char,
            _out_value: *mut f64,
        ) -> bool {
            false
        }

        unsafe extern "C" fn ext_params_flush(
            plugin: *const $crate::ClapPlugin,
            in_ev: *const $crate::ClapInputEvents,
            _out_ev: *const $crate::ClapOutputEvents,
        ) {
            if plugin.is_null() {
                return;
            }
            let b = &mut *((*plugin).plugin_data as *mut PluginBox);
            $crate::drain_param_events(&mut b.dsp, in_ev);
        }

        static PARAMS_EXT: $crate::ClapPluginParams = $crate::ClapPluginParams {
            count: ext_params_count,
            get_info: ext_params_get_info,
            get_value: ext_params_get_value,
            value_to_text: ext_params_val_to_text,
            text_to_value: ext_params_text_to_val,
            flush: ext_params_flush,
        };

        unsafe extern "C" fn ext_latency_get(plugin: *const $crate::ClapPlugin) -> u32 {
            if plugin.is_null() {
                return 0;
            }
            let b = &*((*plugin).plugin_data as *const PluginBox);
            b.dsp.latency_samples()
        }

        static LATENCY_EXT: $crate::ClapPluginLatency = $crate::ClapPluginLatency {
            get: ext_latency_get,
        };

        unsafe extern "C" fn ext_ports_count(_plugin: *const $crate::ClapPlugin, _is_input: bool) -> u32 {
            1
        }

        unsafe extern "C" fn ext_ports_get(
            _plugin: *const $crate::ClapPlugin,
            index: u32,
            _is_input: bool,
            info: *mut $crate::ClapAudioPortInfo,
        ) -> bool {
            if index != 0 || info.is_null() {
                return false;
            }
            let out = &mut *info;
            out.id = 0;
            $crate::copy_str_to_buf(MAIN_PORT_NAME, &mut out.name);
            out.flags = $crate::CLAP_AUDIO_PORT_IS_MAIN;
            out.channel_count = 2;
            out.port_type = STEREO_PORT_TYPE.as_ptr() as *const core::ffi::c_char;
            out.in_place_pair = 0;
            true
        }

        static AUDIO_PORTS_EXT: $crate::ClapPluginAudioPorts = $crate::ClapPluginAudioPorts {
            count: ext_ports_count,
            get: ext_ports_get,
        };

        unsafe extern "C" fn p_get_extension(
            _plugin: *const $crate::ClapPlugin,
            id: *const core::ffi::c_char,
        ) -> *const core::ffi::c_void {
            if $crate::cstr_eq(id, b"clap.params") {
                (&PARAMS_EXT as *const $crate::ClapPluginParams) as *const core::ffi::c_void
            } else if $crate::cstr_eq(id, b"clap.latency") {
                (&LATENCY_EXT as *const $crate::ClapPluginLatency) as *const core::ffi::c_void
            } else if $crate::cstr_eq(id, b"clap.audio-ports") {
                (&AUDIO_PORTS_EXT as *const $crate::ClapPluginAudioPorts) as *const core::ffi::c_void
            } else {
                core::ptr::null()
            }
        }

        unsafe extern "C" fn p_on_main_thread(_plugin: *const $crate::ClapPlugin) {}

        unsafe extern "C" fn f_get_count(_f: *const $crate::ClapPluginFactory) -> u32 {
            1
        }

        unsafe extern "C" fn f_get_desc(
            _f: *const $crate::ClapPluginFactory,
            index: u32,
        ) -> *const $crate::ClapPluginDescriptor {
            if index == 0 {
                <$ty as $crate::ClapDsp>::descriptor() as *const $crate::ClapPluginDescriptor
            } else {
                core::ptr::null()
            }
        }

        unsafe extern "C" fn f_create(
            _f: *const $crate::ClapPluginFactory,
            _host: *const $crate::ClapHost,
            _plugin_id: *const core::ffi::c_char,
        ) -> *const $crate::ClapPlugin {
            let boxed = Box::new(PluginBox {
                plugin: $crate::ClapPlugin {
                    desc: <$ty as $crate::ClapDsp>::descriptor() as *const $crate::ClapPluginDescriptor,
                    plugin_data: core::ptr::null_mut(),
                    init: p_init,
                    destroy: p_destroy,
                    activate: p_activate,
                    deactivate: p_deactivate,
                    start_processing: p_start,
                    stop_processing: p_stop,
                    reset: p_reset,
                    process: p_process,
                    get_extension: p_get_extension,
                    on_main_thread: p_on_main_thread,
                },
                dsp: <$ty as $crate::ClapDsp>::new(48000.0),
            });
            let raw = Box::into_raw(boxed);
            (*raw).plugin.plugin_data = raw as *mut core::ffi::c_void;
            &(*raw).plugin as *const $crate::ClapPlugin
        }

        static FACTORY: $crate::ClapPluginFactory = $crate::ClapPluginFactory {
            get_plugin_count: f_get_count,
            get_plugin_descriptor: f_get_desc,
            create_plugin: f_create,
        };

        unsafe extern "C" fn entry_init(_path: *const core::ffi::c_char) -> bool {
            true
        }

        unsafe extern "C" fn entry_deinit() {}

        unsafe extern "C" fn entry_get_factory(factory_id: *const core::ffi::c_char) -> *const core::ffi::c_void {
            if $crate::cstr_eq(factory_id, b"clap.plugin-factory") {
                (&FACTORY as *const $crate::ClapPluginFactory) as *const core::ffi::c_void
            } else {
                core::ptr::null()
            }
        }

        #[no_mangle]
        pub static clap_entry: $crate::ClapPluginEntry = $crate::ClapPluginEntry {
            clap_version: $crate::CLAP_VERSION,
            init: entry_init,
            deinit: entry_deinit,
            get_factory: entry_get_factory,
        };

        #[no_mangle]
        pub unsafe extern "C" fn malloc(size: usize) -> *mut u8 {
            $crate::alloc_bytes(size)
        }

        #[no_mangle]
        pub unsafe extern "C" fn free(ptr: *mut u8) {
            $crate::free_bytes(ptr);
        }
    };
}
