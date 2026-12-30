const express = require('express');
const InkDoc = require('./model');
const { upload } = require('./upload');
const imagekit = require('./imagekit');
const aiRoutes = require('./ai');

const router = express.Router();

const wrap = (fn) => (req, res, next) => fn(req, res, next).catch(next);

const MARKS_ID = 'important-marks';
const META_ID = 'state-meta';

// Monotonic save counter. Clients send back the version they loaded so a
// stale client (e.g. a phone/laptop tab opened before edits elsewhere) gets a
// 409 instead of silently overwriting newer data with its old snapshot.
async function currentVersion() {
  const meta = await InkDoc.findById(META_ID).lean();
  return (meta && meta.version) || 0;
}

// What was deleted, in the shape of the notebook (see model.js).
async function loadTrash() {
  const docs = await InkDoc.find({ kind: 'trash' }).sort({ position: 1 }).lean();
  return docs.map((doc) => doc.subject);
}

router.use('/ai', aiRoutes);

router.get('/health', (req, res) => {
  res.json({ ok: true });
});

router.get(
  '/state',
  wrap(async (req, res) => {
    const [subjects, trash, marksDoc, version] = await Promise.all([
      InkDoc.find({ kind: 'subject' }).sort({ position: 1 }).lean(),
      loadTrash(),
      InkDoc.findById(MARKS_ID).lean(),
      currentVersion(),
    ]);
    res.json({
      subjects: subjects.map(({ kind, createdAt, updatedAt, __v, ...subject }) => subject),
      trash,
      important: (marksDoc && marksDoc.marks) || [],
      version,
    });
  })
);

router.put(
  '/state',
  wrap(async (req, res) => {
    // `trash` is only sent when it changed. Without it the Trash stays as it is, so a
    // client that doesn't know about the Trash can't empty it.
    const { subjects, important, trash, baseVersion } = req.body ?? {};
    if (!Array.isArray(subjects) || !Array.isArray(important) || !Array.isArray(trash ?? [])) {
      return res.status(400).json({ error: 'Body must be { subjects: [], important: [], trash?: [] }' });
    }
    for (const subject of [...subjects, ...(trash ?? [])]) {
      if (!subject || typeof subject._id !== 'string' || !subject._id) {
        return res.status(400).json({ error: 'Every subject needs a string _id' });
      }
    }

    const version = await currentVersion();
    if (typeof baseVersion === 'number' && baseVersion !== version) {
      return res.status(409).json({
        error: 'Notes were changed from another device since this one loaded.',
        version,
      });
    }
    // A client that failed to load starts with an empty notebook; never let
    // that snapshot erase real data. (Moving the last subject to the Trash is fine.)
    if (!subjects.length && !trash && (await InkDoc.countDocuments({ kind: 'subject' })) > 0) {
      return res.status(409).json({
        error: 'Refusing to erase all notes — reload to get the latest data first.',
        version,
      });
    }

    const docs = [
      ...(trash ?? []).map((subject, position) => ({ _id: `trash:${subject._id}`, kind: 'trash', position, subject })),
      ...subjects.map((subject, position) => ({ ...subject, kind: 'subject', position })),
    ];
    const ops = docs.map((doc) => ({
      replaceOne: { filter: { _id: doc._id }, replacement: doc, upsert: true },
    }));
    // After the writes, so a subject on its way to or from the Trash is never in neither.
    ops.push({
      deleteMany: {
        filter: { kind: { $in: trash ? ['subject', 'trash'] : ['subject'] }, _id: { $nin: docs.map((doc) => doc._id) } },
      },
    });
    ops.push({
      replaceOne: {
        filter: { _id: MARKS_ID },
        replacement: { _id: MARKS_ID, kind: 'important-marks', marks: important },
        upsert: true,
      },
    });
    ops.push({
      replaceOne: {
        filter: { _id: META_ID },
        replacement: { _id: META_ID, kind: 'state-meta', version: version + 1 },
        upsert: true,
      },
    });

    const [inTrash] = await Promise.all([trash ?? loadTrash(), InkDoc.bulkWrite(ops, { ordered: true })]);
    res.json({ ok: true, savedAt: new Date().toISOString(), version: version + 1 });

    // Fire-and-forget: delete ImageKit files no longer referenced anywhere in
    // the saved state or the Trash (unsaved fresh uploads get a grace window).
    imagekit.collectGarbage({ subjects, important, trash: inTrash });
  })
);

router.post(
  '/uploads',
  upload.single('file'),
  wrap(async (req, res) => {
    if (!imagekit.isConfigured()) return res.status(503).json(imagekit.NOT_CONFIGURED);
    if (!req.file) return res.status(400).json({ error: 'No file provided (field name: file)' });
    const stored = await imagekit.storeImage(req.file);
    await imagekit.registerUpload(stored);
    res.status(201).json({ url: stored.url });
  })
);

module.exports = router;
