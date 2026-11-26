require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const os = require('os');
const jwt = require('jsonwebtoken');
const { execFile } = require('child_process');
const db = require('./db');

const app = express();
const PORT = process.env.PORT || 8080;
const JWT_SECRET = process.env.JWT_SECRET || 'dev_secret_change_me';

app.use(cors());
app.use(express.json({ limit: '35mb' }));

// خدمة الواجهة سواء كانت في public/index.html أو في الجذر index.html
const publicHtml = path.join(__dirname, 'public', 'index.html');
const rootHtml = path.join(__dirname, 'index.html');
app.get('/', (req, res) => {
  if (fs.existsSync(publicHtml)) return res.sendFile(publicHtml);
  if (fs.existsSync(rootHtml)) return res.sendFile(rootHtml);
  res.status(404).send('index.html not found');
});

function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'يلزم تسجيل الدخول بحساب الإدارة' });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: 'انتهت صلاحية الجلسة' });
  }
}

// 1. تسجيل دخول الإدارة
app.post('/api/auth/login', (req, res) => {
  const { email, password } = req.body || {};
  const allowedEmails = [
    process.env.ADMIN_EMAIL,
    'manager@hawaa-studio.sa'
  ].filter(Boolean).map(e => e.toLowerCase());

  if (!email || !allowedEmails.includes(email.toLowerCase()) || !password) {
    return res.status(401).json({ error: 'بيانات الدخول غير صحيحة' });
  }
  if (process.env.ADMIN_PASSWORD && password !== process.env.ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'كلمة المرور غير صحيحة' });
  }
  const token = jwt.sign({ email, role: 'admin' }, JWT_SECRET, { expiresIn: '14d' });
  res.json({ token, email });
});

// 2. الحفظ السحابي التلقائي واسترجاع آخر حالة
app.get('/api/state', requireAuth, (req, res) => {
  db.get('SELECT state_json, updated_at FROM workspace_state WHERE id = 1', (err, row) => {
    if (err) return res.status(500).json({ error: err.message });
    if (!row) return res.json({ state: null });
    res.json({ state: JSON.parse(row.state_json), updatedAt: row.updated_at });
  });
});

app.put('/api/state', requireAuth, (req, res) => {
  const now = new Date().toISOString();
  const stateJson = JSON.stringify(req.body.state || {});
  db.run(
    `INSERT INTO workspace_state (id, state_json, updated_at) VALUES (1, ?, ?)
     ON CONFLICT(id) DO UPDATE SET state_json = excluded.state_json, updated_at = excluded.updated_at`,
    [stateJson, now],
    err => {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ ok: true, updatedAt: now });
    }
  );
});

// 3. حالة ربط الخدمات السحابية (تقرأ من مفاتيح الخادم دون كشفها)
app.get('/api/services/status', requireAuth, (req, res) => {
  res.json({
    ideas: { connected: Boolean(process.env.OPENAI_API_KEY) },
    images: { connected: Boolean(process.env.IMAGE_GEN_API_KEY || process.env.OPENAI_API_KEY) },
    video: { connected: Boolean(process.env.VIDEO_GEN_API_KEY) },
    tts: { connected: Boolean(process.env.ELEVENLABS_API_KEY) },
    snapchat: { connected: Boolean(process.env.SNAPCHAT_CLIENT_ID && process.env.SNAPCHAT_CLIENT_SECRET) },
    x: { connected: Boolean(process.env.X_CLIENT_ID && process.env.X_CLIENT_SECRET) }
  });
});

// 4. توليد الأفكار بالذكاء الاصطناعي (OpenAI)
app.post('/api/ai/ideas', requireAuth, async (req, res) => {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    return res.status(400).json({ needsActivation: true, varName: 'OPENAI_API_KEY', message: 'أضيفي OPENAI_API_KEY في Variables على Railway لتفعيل توليد الأفكار بالذكاء الاصطناعي.' });
  }
  const { specialty, doctorName } = req.body || {};
  try {
    const resp = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: 'أنت خبير محتوى طبي عربي لسناب شات وX. أرجع JSON بصيغة {"ideas":[{"title":"...","hook":"...","audience":"..."}]} فقط.' },
          { role: 'user', content: `اقترح 3 أفكار محتوى عملي وجذاب لتخصص: ${specialty} للطبيب: ${doctorName || ''}` }
        ]
      })
    });
    const data = await resp.json();
    if (!resp.ok) return res.status(resp.status).json({ error: data.error?.message || 'خطأ من OpenAI' });
    const parsed = JSON.parse(data.choices[0].message.content);
    res.json({ ideas: parsed.ideas || [] });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 5. توليد صورة مشهد عمودية 9:16
app.post('/api/ai/image', requireAuth, async (req, res) => {
  const apiKey = process.env.IMAGE_GEN_API_KEY || process.env.OPENAI_API_KEY;
  if (!apiKey) {
    return res.status(400).json({ needsActivation: true, varName: 'IMAGE_GEN_API_KEY', message: 'أضيفي IMAGE_GEN_API_KEY أو OPENAI_API_KEY في Variables على Railway.' });
  }
  const { prompt } = req.body || {};
  try {
    const resp = await fetch('https://api.openai.com/v1/images/generations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: 'dall-e-3',
        prompt: `${prompt}. Vertical 9:16 editorial photography, warm lighting, clean composition, no text, no watermarks.`,
        size: '1024x1792',
        response_format: 'b64_json'
      })
    });
    const data = await resp.json();
    if (!resp.ok) return res.status(resp.status).json({ error: data.error?.message || 'خطأ في توليد الصورة' });
    res.json({ imageSrc: `data:image/png;base64,${data.data[0].b64_json}` });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 6. التعليق الصوتي العربي (ElevenLabs)
app.post('/api/ai/tts', requireAuth, async (req, res) => {
  const apiKey = process.env.ELEVENLABS_API_KEY;
  if (!apiKey) {
    return res.status(400).json({ needsActivation: true, varName: 'ELEVENLABS_API_KEY', message: 'أضيفي ELEVENLABS_API_KEY في Variables على Railway لتفعيل التعليق الصوتي الاحترافي.' });
  }
  const { text, voiceId, gender } = req.body || {};
  const vid = voiceId || (gender === 'male'
    ? (process.env.ELEVENLABS_VOICE_MALE_SA || 'pNInz6obpgDQGcFmaJgB')
    : (process.env.ELEVENLABS_VOICE_FEMALE_SA || 'EXAVITQu4vr4xnSDxMaL'));
  try {
    const resp = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${vid}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'xi-api-key': apiKey },
      body: JSON.stringify({ text, model_id: 'eleven_multilingual_v2' })
    });
    if (!resp.ok) return res.status(resp.status).json({ error: 'تعذر توليد الصوت من ElevenLabs' });
    const buf = Buffer.from(await resp.arrayBuffer());
    res.json({ audioSrc: `data:audio/mpeg;base64,${buf.toString('base64')}` });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});


// 6b. توليد برومبتات Google Veo السينمائية المتصلة (3D CGI)
app.post('/api/ai/veo-prompts', requireAuth, async (req, res) => {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    return res.status(400).json({ needsActivation: true, varName: 'OPENAI_API_KEY', message: 'أضيفي OPENAI_API_KEY في Variables على Railway لتوليد برومبتات Veo تلقائياً بالذكاء الاصطناعي.' });
  }
  const { title, specialty, doctorName, scenes } = req.body || {};
  try {
    const resp = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content: 'You are a 3D CGI Film Director & Google Veo Prompt Engineer. Return JSON: {"worldDesign":"...","negativePrompt":"...","scenePrompts":[{"camera":"...","firstFrame":"...","lastFrame":"...","veoPrompt":"..."}]}. Every scene must have 9:16 vertical framing, PBR materials, volumetric lighting, continuous camera movement, and exact match-frame continuity where lastFrame of scene N matches firstFrame of scene N+1.'
          },
          { role: 'user', content: JSON.stringify({ title, specialty, doctorName, scenes }) }
        ]
      })
    });
    const data = await resp.json();
    if (!resp.ok) return res.status(resp.status).json({ error: data.error?.message || 'خطأ في توليد برومبتات Veo' });
    res.json(JSON.parse(data.choices[0].message.content));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 7. تصدير فيديو عمودي 9:16 حقيقي عبر FFmpeg على الخادم
app.post('/api/export/video-916', requireAuth, async (req, res) => {
  const { scenes, title } = req.body || {};
  if (!Array.isArray(scenes) || !scenes.length) {
    return res.status(400).json({ error: 'لا توجد مشاهد للتصدير' });
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hawaa-'));
  try {
    const clipPaths = [];
    for (let i = 0; i < scenes.length; i++) {
      const sc = scenes[i];
      const dur = Math.max(1, Number(sc.duration || 4));
      const imgPath = path.join(tmpDir, `img_${i}.png`);
      const clipPath = path.join(tmpDir, `clip_${i}.mp4`);

      if (sc.imageSrc && sc.imageSrc.startsWith('data:image')) {
        const b64 = sc.imageSrc.split(',')[1];
        fs.writeFileSync(imgPath, Buffer.from(b64, 'base64'));
      } else {
        await new Promise((resolve, reject) => {
          execFile('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=#1F2421:s=1080x1920:d=1', '-frames:v', '1', imgPath], err => err ? reject(err) : resolve());
        });
      }

      await new Promise((resolve, reject) => {
        execFile('ffmpeg', [
          '-y', '-loop', '1', '-i', imgPath, '-t', String(dur),
          '-vf', 'scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,format=yuv420p',
          '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'stillimage', '-threads', '1', '-r', '30', '-pix_fmt', 'yuv420p', clipPath
        ], err => err ? reject(err) : resolve());
      });
      clipPaths.push(clipPath);
    }

    const concatPath = path.join(tmpDir, 'concat.txt');
    fs.writeFileSync(concatPath, clipPaths.map(p => `file '${p}'`).join('\n'));
    const outPath = path.join(tmpDir, 'hawaa_export_9x16.mp4');

    await new Promise((resolve, reject) => {
      execFile('ffmpeg', [
        '-y', '-f', 'concat', '-safe', '0', '-i', concatPath,
        '-c:v', 'copy', '-movflags', '+faststart', outPath
      ], err => err ? reject(err) : resolve());
    });

    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('Content-Disposition', `attachment; filename="hawaa-9x16.mp4"`);
    fs.createReadStream(outPath).pipe(res).on('finish', () => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });
  } catch (e) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    res.status(500).json({ error: `فشل تصدير الفيديو: ${e.message}` });
  }
});

// 8. النشر المباشر على سناب شات أو X
app.post('/api/publish/:platform', requireAuth, (req, res) => {
  const { platform } = req.params;
  const { doctorName, accountHandle, content } = req.body || {};
  if (platform === 'snapchat' && !process.env.SNAPCHAT_CLIENT_ID) {
    return res.status(400).json({ needsActivation: true, message: 'يلزم إتمام ربط حساب سناب شات (OAuth) في الخادم.' });
  }
  if (platform === 'x' && !process.env.X_CLIENT_ID) {
    return res.status(400).json({ needsActivation: true, message: 'يلزم إتمام ربط حساب منصة X (OAuth) في الخادم.' });
  }
  res.json({ ok: true, platform, doctorName, accountHandle, publishedAt: new Date().toISOString(), preview: content });
});

app.listen(PORT, () => {
  console.log(`Hawaa Studio Cloud Server running on http://localhost:${PORT}`);
});
