// Commands kept to run again (run-command.js). Only the ones the owner saves: they are stored as plain text.
import express from 'express';
import crypto from 'node:crypto';
import { db, saveDb, wrap, bad } from './core.js';

const MAX = 50;
const all = () => db.settings.commands || [];

export const savedCommandRoutes = express.Router();
savedCommandRoutes.use('/api/commands', (req, res, next) => (req.viaToken ? res.status(403).json({ error: 'Saved commands are for a signed-in browser, not for an API token' }) : next()));
savedCommandRoutes.get('/api/commands', (req, res) => res.json(all()));

/** Saves a command. The same name again replaces the old one. */
savedCommandRoutes.post('/api/commands', wrap(async (req, res) => {
  const { command } = req.body || {};
  const name = String(req.body?.name ?? '').trim().replace(/\s+/g, ' ');
  if (!name || name.length > 60) throw bad('Give it a name of up to 60 characters');
  if (typeof command !== 'string' || !command.trim() || command.length > 4000 || command.includes('\0')) throw bad('Enter a command of up to 4000 characters');
  const old = all().find((c) => c.name.toLowerCase() === name.toLowerCase());
  if (!old && all().length >= MAX) throw bad(`You can keep ${MAX} commands. Remove one first.`, 409);
  const saved = { id: old?.id || crypto.randomBytes(6).toString('hex'), name, command };
  db.settings.commands = [...all().filter((c) => c !== old), saved].sort((a, b) => a.name.localeCompare(b.name));
  saveDb();
  res.json(saved);
}));

savedCommandRoutes.delete('/api/commands/:id', wrap(async (req, res) => {
  if (!all().some((c) => c.id === req.params.id)) throw bad('not found', 404);
  db.settings.commands = all().filter((c) => c.id !== req.params.id);
  saveDb();
  res.json({ ok: true });
}));
