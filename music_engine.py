import argparse
import math
import os
import random
import re
import shutil
import struct
import subprocess
import tempfile
import wave

SR = 44100


def report(pct, stage):
    pct_int = max(1, min(100, int(round(pct))))
    print(f"PROGRESS: {pct_int} | {stage}", flush=True)


def clean_lyrics_lines(lyrics_text):
    lines = []
    for raw_line in (lyrics_text or "").splitlines():
        line = raw_line.strip()
        if not line:
            continue
        line = re.sub(r"^\s*[\(\[].*?[\)\]]\s*", "", line).strip()
        if line:
            lines.append(line)
    if not lines and lyrics_text and lyrics_text.strip():
        lines = [s.strip() for s in re.split(r"[.!?]+", lyrics_text.strip()) if s.strip()]
    return lines or ["I'm standing in the dark tonight, singing every word I feel."]


def estimate_voice_pitch_hz(voice_path, work_dir):
    """Estimates rough fundamental pitch (Hz) from user's voice note via ffmpeg + WAV."""
    wav_path = os.path.join(work_dir, "ref_pitch.wav")
    try:
        subprocess.run(
            [
                "ffmpeg", "-y", "-i", voice_path,
                "-ac", "1", "-ar", str(SR),
                "-af", "highpass=f=85,lowpass=f=450",
                wav_path,
            ],
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        with wave.open(wav_path, "rb") as wf:
            raw = wf.readframes(min(wf.getnframes(), SR * 20))
        if not raw:
            return 135.0
        samples = struct.unpack(f"<{len(raw)//2}h", raw)
        crossings = 0
        active = 0
        for i in range(1, len(samples)):
            if abs(samples[i]) > 600:
                active += 1
                if (samples[i - 1] <= 0 < samples[i]) or (samples[i - 1] >= 0 > samples[i]):
                    crossings += 1
        if active > SR // 2 and crossings > 10:
            est_hz = (crossings / 2.0) / (active / SR)
            return max(95.0, min(210.0, est_hz))
    except Exception:
        pass
    finally:
        try:
            os.remove(wav_path)
        except OSError:
            pass
    return 135.0


def synth_lyric_line_wav(line_text, out_wav, pitch_hz, semitone_shift=0, tempo_wpm=128):
    """Synthesizes a lyric line via espeak-ng if present; otherwise generates a syllabic vocal melody."""
    has_espeak = shutil.which("espeak-ng") is not None
    if has_espeak:
        espeak_pitch = max(15, min(85, int(round(((pitch_hz - 85.0) / 135.0) * 70.0 + 15.0))))
        tmp_raw = out_wav + ".raw.wav"
        subprocess.run(
            [
                "espeak-ng",
                "-v", "en+m3",
                "-p", str(espeak_pitch),
                "-s", str(tempo_wpm),
                "-w", tmp_raw,
                line_text,
            ],
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        ratio = math.pow(2.0, semitone_shift / 12.0)
        shifted_sr = max(8000, int(round(SR * ratio)))
        tempo_fix = max(0.5, min(2.0, 1.0 / ratio))
        subprocess.run(
            [
                "ffmpeg", "-y", "-i", tmp_raw,
                "-ac", "1", "-ar", str(SR),
                "-af", f"asetrate={shifted_sr},aresample={SR},atempo={tempo_fix:.5f},highpass=f=120,lowpass=f=5200",
                out_wav,
            ],
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        try:
            os.remove(tmp_raw)
        except OSError:
            pass
        return

    # Fallback when espeak-ng is not installed: syllable-paced melodic vocal phrase
    words = [w for w in re.findall(r"[A-Za-z']+", line_text) if w]
    syllables = max(3, min(14, len(words)))
    syl_dur = 0.28
    total_dur = syllables * syl_dur + 0.15
    n_samples = int(total_dur * SR)
    base_f = pitch_hz * math.pow(2.0, semitone_shift / 12.0)
    scale_mults = (1.0, 1.122, 1.189, 1.335, 1.498, 1.189)
    seed_val = sum(ord(c) for c in line_text) % 9973
    rng = random.Random(seed_val)

    samples = []
    syl_samples = int(syl_dur * SR)
    for idx in range(n_samples):
        s_idx = min(syllables - 1, idx // max(1, syl_samples))
        local_t = (idx % max(1, syl_samples)) / SR
        f = base_f * scale_mults[(s_idx + seed_val) % len(scale_mults)]
        env = min(1.0, local_t / 0.025) * math.exp(-local_t * 5.5)
        # Formant-like dual harmonic + subtle breathiness
        vocal = (
            0.65 * math.sin(2.0 * math.pi * f * local_t)
            + 0.25 * math.sin(2.0 * math.pi * (f * 2.0) * local_t)
            + 0.10 * math.sin(2.0 * math.pi * (f * 3.0) * local_t)
            + 0.04 * rng.gauss(0.0, 1.0)
        ) * env
        samples.append(vocal)

    write_wav(out_wav, samples)


def read_wav_f32(wav_path):
    with wave.open(wav_path, "rb") as wf:
        raw = wf.readframes(wf.getnframes())
    if not raw:
        return []
    vals = struct.unpack(f"<{len(raw)//2}h", raw)
    return [v / 32767.0 for v in vals]


def write_wav(path, samples_f32, sr=SR):
    with wave.open(path, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        frames = bytearray()
        for x in samples_f32:
            clamped = max(-1.0, min(1.0, x))
            frames.extend(struct.pack("<h", int(clamped * 32767.0)))
        wf.writeframes(bytes(frames))


def make_melodic_instrumental(duration_sec, bpm=112, seed_val=42):
    """Builds chords, melodic hook, 808 bassline, and drums."""
    rng = random.Random(seed_val)
    total_samples = int(duration_sec * SR)
    out = [0.0] * total_samples

    beat_sec = 60.0 / bpm
    step_sec = beat_sec / 4.0
    step_samples = max(1, int(step_sec * SR))
    num_steps = int(math.ceil(total_samples / step_samples))

    chords = [
        (174.61, 207.65, 261.63, 349.23),  # Fm
        (138.59, 174.61, 207.65, 277.18),  # Db
        (207.65, 261.63, 311.13, 415.30),  # Ab
        (155.56, 196.00, 233.08, 311.13),  # Eb
    ]
    bass_notes = (87.31, 69.30, 103.83, 77.78)
    melody_notes = [349.23, 311.13, 261.63, 233.08, 207.65, 261.63, 311.13, 277.18]

    report(25, "Composing melancholic chords & melody")
    bar_samples = max(1, int(4.0 * beat_sec * SR))
    num_bars = int(math.ceil(total_samples / bar_samples))

    for b in range(num_bars):
        b_start = b * bar_samples
        b_end = min(total_samples, (b + 1) * bar_samples)
        seg_len = b_end - b_start
        chord = chords[(b // 2) % len(chords)]
        mel_freq = melody_notes[b % len(melody_notes)]
        is_chorus = (b % 8) >= 4

        for i in range(seg_len):
            t = i / SR
            dur = max(0.01, seg_len / SR)
            env = min(1.0, t / 0.18) * min(1.0, max(0.0, (dur - t) / 0.25))

            pad_val = (
                0.055 * math.sin(2.0 * math.pi * chord[0] * t)
                + 0.045 * math.sin(2.0 * math.pi * chord[1] * t)
                + 0.040 * math.sin(2.0 * math.pi * chord[2] * t)
            ) * env

            hook_amp = 0.12 if is_chorus else 0.055
            hook_env = math.exp(-t * 2.4) * min(1.0, t / 0.02)
            lead_val = hook_amp * hook_env * (
                0.75 * math.sin(2.0 * math.pi * mel_freq * t)
                + 0.25 * math.sin(2.0 * math.pi * (mel_freq * 2.0) * t)
            )

            out[b_start + i] += pad_val + lead_val

        if b % 4 == 0:
            pct = 25 + int(((b + 1) / max(1, num_bars)) * 20)
            report(pct, f"Arranging chords & melody ({b + 1}/{num_bars} bars)")

    report(45, "Rendering 808 bassline, kicks & hi-hats")
    last_step_pct = 45
    for s in range(num_steps):
        start = s * step_samples
        if start >= total_samples:
            break
        bar = s // 16
        step_in_bar = s % 16
        prog_idx = (bar // 2) % len(bass_notes)
        is_chorus = (bar % 8) >= 4
        is_intro = bar < 2

        if not is_intro and step_in_bar in (0, 7, 10):
            b_len = min(total_samples - start, int(step_sec * 4.5 * SR))
            base_f = bass_notes[prog_idx]
            glide_f = base_f * (1.25 if step_in_bar == 7 else 1.0)
            for i in range(b_len):
                t = i / SR
                f = glide_f + (base_f - glide_f) * min(1.0, t / 0.08)
                env = min(1.0, t / 0.01) * math.exp(-t * 2.6)
                out[start + i] += 0.28 * env * math.sin(2.0 * math.pi * f * t)

        if not is_intro and step_in_bar in (0, 6, 8, 14):
            k_len = min(total_samples - start, int(0.28 * SR))
            phase = 0.0
            for i in range(k_len):
                t = i / SR
                freq = 115.0 * math.exp(-t * 24.0) + 48.0
                phase += (2.0 * math.pi * freq) / SR
                out[start + i] += 0.45 * math.exp(-t * 12.0) * math.sin(phase)

        if not is_intro and step_in_bar in (4, 12):
            s_len = min(total_samples - start, int(0.18 * SR))
            prev = 0.0
            for i in range(s_len):
                t = i / SR
                n = rng.gauss(0.0, 1.0)
                hp = n - 0.5 * prev
                prev = n
                out[start + i] += 0.24 * math.exp(-t * 22.0) * hp

        hat_hit = (step_in_bar % 2 == 0) or (is_chorus and step_in_bar % 2 == 1)
        if hat_hit:
            h_len = min(total_samples - start, int(0.06 * SR))
            prev_h = 0.0
            for i in range(h_len):
                t = i / SR
                hn = rng.gauss(0.0, 1.0)
                hh = hn - prev_h
                prev_h = hn
                out[start + i] += 0.075 * math.exp(-t * 60.0) * hh

        pct = 45 + ((s + 1) / max(1, num_steps)) * 15
        if int(pct) >= last_step_pct + 3 or s == num_steps - 1:
            last_step_pct = int(pct)
            report(pct, f"Layering drums & 808 ({int(((s + 1)/max(1, num_steps))*100)}%)")

    return out


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--lyrics", default="")
    parser.add_argument("--voice", required=True)
    parser.add_argument("--duration", type=int, default=240)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()

    report(3, "Analyzing your voice reference & lyrics")
    duration_sec = max(60, min(420, int(args.duration)))
    total_samples = int(duration_sec * SR)
    work_dir = os.path.dirname(os.path.abspath(args.out))
    os.makedirs(work_dir, exist_ok=True)

    voice_hz = estimate_voice_pitch_hz(args.voice, work_dir)
    lines = clean_lyrics_lines(args.lyrics)
    melody_contour = [0, -2, 2, 0, 3, 2, 0, -2]

    has_espeak = shutil.which("espeak-ng") is not None
    mode_note = "espeak-ng vocal" if has_espeak else "melodic syllable synth"
    report(10, f"Voice ~{int(voice_hz)}Hz • {len(lines)} lines ({mode_note})")

    mix = make_melodic_instrumental(
        duration_sec,
        bpm=112,
        seed_val=sum(ord(c) for c in (args.lyrics or "harrison")) % 99991,
    )

    report(62, "Rendering vocal melody & harmony layers")
    usable_start = int(6.0 * SR)
    usable_end = max(usable_start + SR, total_samples - int(5.0 * SR))
    slot_len = max(SR * 2, (usable_end - usable_start) // max(1, len(lines)))

    with tempfile.TemporaryDirectory(dir=work_dir) as tmpdir:
        for idx, line in enumerate(lines):
            lead_wav = os.path.join(tmpdir, f"lead_{idx}.wav")
            harm_wav = os.path.join(tmpdir, f"harm_{idx}.wav")
            shift_semis = melody_contour[idx % len(melody_contour)]

            synth_lyric_line_wav(line, lead_wav, voice_hz, semitone_shift=shift_semis, tempo_wpm=128)
            synth_lyric_line_wav(line, harm_wav, voice_hz, semitone_shift=shift_semis + 3, tempo_wpm=128)

            lead_samples = read_wav_f32(lead_wav)
            harm_samples = read_wav_f32(harm_wav)

            start_pos = usable_start + idx * slot_len
            if start_pos >= total_samples:
                break

            peak = max((abs(x) for x in lead_samples), default=0.0)
            gain = (0.55 / peak) if peak > 1e-5 else 0.0

            for i, s_val in enumerate(lead_samples):
                pos = start_pos + i
                if pos >= total_samples:
                    break
                mix[pos] += s_val * gain

            for i, h_val in enumerate(harm_samples):
                pos = start_pos + i
                if pos >= total_samples:
                    break
                mix[pos] += h_val * gain * 0.30

            if (idx + 1) % max(1, len(lines) // 4) == 0 or idx == len(lines) - 1:
                pct = 62 + int(((idx + 1) / len(lines)) * 24)
                report(pct, f"Arranging vocal phrase {idx + 1}/{len(lines)}")

    report(88, "Mastering full track & fading edges")
    fade_in = min(total_samples, int(1.5 * SR))
    fade_out = min(total_samples, int(3.0 * SR))
    for i in range(fade_in):
        mix[i] *= i / fade_in
    for i in range(fade_out):
        idx_rev = total_samples - 1 - i
        mix[idx_rev] *= i / fade_out

    raw_mix_wav = os.path.join(work_dir, "master_mix.wav")
    write_wav(raw_mix_wav, mix)

    report(94, "Encoding final MP3 audio")
    subprocess.run(
        [
            "ffmpeg", "-y", "-i", raw_mix_wav,
            "-c:a", "libmp3lame", "-b:a", "192k",
            args.out,
        ],
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )

    try:
        os.remove(raw_mix_wav)
    except OSError:
        pass

    report(100, "Track complete & ready!")


if __name__ == "__main__":
    main()
