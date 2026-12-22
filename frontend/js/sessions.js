// sessions.js — MarketPulse session state and CRUD
import { loadSessions, saveSessions, loadActiveSessionId, saveActiveSessionId, generateId, nowISO } from './storage.js';

let sessions = [];
let activeSessionId = null;

export function initSessions() {
  sessions = loadSessions();
  activeSessionId = loadActiveSessionId();
}

export function getSessions() {
  return sessions;
}

export function getSessionById(id) {
  return sessions.find(s => s.id === id) || null;
}

export function getActiveSession() {
  if (!activeSessionId) return null;
  return getSessionById(activeSessionId);
}

export function getActiveSessionId() {
  return activeSessionId;
}

export function createSession(name) {
  const session = {
    id: generateId(),
    name: name.trim(),
    createdAt: nowISO(),
    updatedAt: nowISO(),
    status: 'active',
    documents: []
  };
  sessions.unshift(session);
  saveSessions(sessions);
  return session;
}

export function renameSession(id, newName) {
  const session = getSessionById(id);
  if (!session) return false;
  session.name = newName.trim();
  session.updatedAt = nowISO();
  saveSessions(sessions);
  return true;
}

export function deleteSession(id) {
  const idx = sessions.findIndex(s => s.id === id);
  if (idx === -1) return false;
  sessions.splice(idx, 1);
  if (activeSessionId === id) {
    activeSessionId = null;
    saveActiveSessionId(null);
  }
  saveSessions(sessions);
  return true;
}

export function setActiveSession(id) {
  activeSessionId = id;
  saveActiveSessionId(id);
}

export function clearActiveSession() {
  activeSessionId = null;
  saveActiveSessionId(null);
}

export function getTotalDocumentCount() {
  return sessions.reduce((sum, s) => sum + (s.documents ? s.documents.length : 0), 0);
}

export function getRecentSessions(count) {
  return [...sessions]
    .sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt))
    .slice(0, count);
}
