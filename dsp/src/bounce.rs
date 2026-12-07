use crate::math::{clamp, Rng};
use flacenc::bitsink::ByteSink;
use flacenc::component::BitRepr;
use flacenc::config;
use flacenc::error::Verify;
use flacenc::source::MemSource;

/// Encode stereo float PCM into standard WAV (16-bit PCM with TPDF dither, 24-bit PCM with TPDF dither, or 32-bit IEEE float).
pub fn encode_wav(left: &[f32], right: &[f32], sample_rate: u32, bit_depth: u16) -> Vec<u8> {
    let frames = left.len().min(right.len());
    let channels: u16 = 2;
    let (format_tag, bps): (u16, u16) = match bit_depth {
        16 => (1, 16),
        24 => (1, 24),
        _ => (3, 32), // IEEE float
    };
    let bytes_per_sample = (bps / 8) as usize;
    let block_align = channels * (bps / 8);
    let byte_rate = sample_rate * (block_align as u32);
    let data_bytes = frames * (channels as usize) * bytes_per_sample;
    let riff_size = 36 + data_bytes;

    let mut out = Vec::with_capacity(44 + data_bytes);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(riff_size as u32).to_le_bytes());
    out.extend_from_slice(b"WAVE");
    out.extend_from_slice(b"fmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&format_tag.to_le_bytes());
    out.extend_from_slice(&channels.to_le_bytes());
    out.extend_from_slice(&sample_rate.to_le_bytes());
    out.extend_from_slice(&byte_rate.to_le_bytes());
    out.extend_from_slice(&block_align.to_le_bytes());
    out.extend_from_slice(&bps.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&(data_bytes as u32).to_le_bytes());

    let mut rng = Rng::new(0xdead_beef_1234_5678);

    match bps {
        16 => {
            for i in 0..frames {
                for s in [left[i] as f64, right[i] as f64] {
                    let d = clamp(s, -1.0, 1.0) * 32767.0 + rng.tpdf();
                    let q = d.round().clamp(-32768.0, 32767.0) as i16;
                    out.extend_from_slice(&q.to_le_bytes());
                }
            }
        }
        24 => {
            for i in 0..frames {
                for s in [left[i] as f64, right[i] as f64] {
                    let d = clamp(s, -1.0, 1.0) * 8388607.0 + rng.tpdf();
                    let q = d.round().clamp(-8388608.0, 8388607.0) as i32;
                    let b = q.to_le_bytes();
                    out.push(b[0]);
                    out.push(b[1]);
                    out.push(b[2]);
                }
            }
        }
        _ => {
            for i in 0..frames {
                out.extend_from_slice(&left[i].to_le_bytes());
                out.extend_from_slice(&right[i].to_le_bytes());
            }
        }
    }

    out
}

/// Real pure-Rust lossless FLAC encoder powered by `flacenc`:
/// Uses FIXED (0..4) + LPC autocorrelation/Levinson-Durbin linear prediction,
/// mid-side / left-side / right-side stereo decorrelation, partitioned Golomb-Rice
/// entropy coding, and RFC 9639 MD5 STREAMINFO signatures (typically 40–60% lossless compression).
pub fn encode_flac(left: &[f32], right: &[f32], sample_rate: u32, bit_depth: u16) -> Vec<u8> {
    let frames = left.len().min(right.len());
    if frames == 0 {
        return Vec::new();
    }

    let bps: usize = if bit_depth >= 24 { 24 } else { 16 };
    let sr = sample_rate.clamp(8000, 192000) as usize;
    let mut rng = Rng::new(0xf1ac_2400_a5a5_5a5a);
    let mut interleaved = Vec::with_capacity(frames * 2);

    if bps == 16 {
        for i in 0..frames {
            for s in [left[i] as f64, right[i] as f64] {
                let d = clamp(s, -1.0, 1.0) * 32767.0 + rng.tpdf();
                interleaved.push(d.round().clamp(-32768.0, 32767.0) as i32);
            }
        }
    } else {
        for i in 0..frames {
            for s in [left[i] as f64, right[i] as f64] {
                let d = clamp(s, -1.0, 1.0) * 8388607.0 + rng.tpdf();
                interleaved.push(d.round().clamp(-8388608.0, 8388607.0) as i32);
            }
        }
    }

    let cfg = config::Encoder::default();
    let verified = match cfg.into_verified() {
        Ok(v) => v,
        Err(_) => return Vec::new(),
    };
    let source = MemSource::from_samples(&interleaved, 2, bps, sr);
    let block_size = verified.block_size.min(frames.max(16));
    let flac_stream = match flacenc::encode_with_fixed_block_size(&verified, source, block_size) {
        Ok(s) => s,
        Err(_) => return Vec::new(),
    };

    let mut sink = ByteSink::new();
    if flac_stream.write(&mut sink).is_err() {
        return Vec::new();
    }
    sink.as_slice().to_vec()
}

/// Convenience 16-bit lossless LPC+Rice FLAC wrapper.
pub fn encode_flac_16(left: &[f32], right: &[f32], sample_rate: u32) -> Vec<u8> {
    encode_flac(left, right, sample_rate, 16)
}
