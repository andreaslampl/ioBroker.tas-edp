'use strict';

/*
 * ioBroker.tas-edp: ioBroker reports to a TAS-Link IV (or any EDP receiver)
 * as if it were a Vanderbilt SPC panel. Every configured message is a SIA
 * event (code + zone number); the TAS-Link maps it to one of its inputs and
 * passes it on like a real alarm panel's message.
 */

const utils = require('@iobroker/adapter-core');
const { EdpPanel, validCode } = require('./lib/panel');

function slug(name, used) {
    const map = { ä: 'ae', ö: 'oe', ü: 'ue', ß: 'ss', Ä: 'ae', Ö: 'oe', Ü: 'ue' };
    let s = String(name || '')
        .replace(/[äöüßÄÖÜ]/g, c => map[c])
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '') || 'meldung';
    let out = s;
    for (let i = 2; used.has(out); i++) {
        out = `${s}_${i}`;
    }
    used.add(out);
    return out;
}

/** Validated message table: [{id, name, area, zone, code, restore, text}]. */
function cleanMessages(rows, log) {
    const used = new Set();
    const out = [];
    for (const r of Array.isArray(rows) ? rows : []) {
        const name = String((r && r.name) || '').trim();
        const code = String((r && r.code) || '').trim().toUpperCase();
        const restore = String((r && r.restore) || '').trim().toUpperCase();
        const zone = Number(r && r.zone);
        const area = Number((r && r.area) || 1);
        if (!name) {
            continue;
        }
        if (!validCode(code)) {
            log.warn(`Meldung "${name}": SIA-Code "${code}" ungültig (zwei Buchstaben, z. B. BA) - übersprungen`);
            continue;
        }
        if (restore && !validCode(restore)) {
            log.warn(`Meldung "${name}": Rückstell-Code "${restore}" ungültig - ohne Rückstellung`);
        }
        if (!Number.isInteger(zone) || zone < 0 || zone > 9999) {
            log.warn(`Meldung "${name}": Zone "${r.zone}" ungültig (0-9999) - übersprungen`);
            continue;
        }
        out.push({
            id: slug(name, used),
            name,
            area: Number.isInteger(area) && area > 0 && area < 256 ? area : 1,
            zone,
            code,
            restore: validCode(restore) ? restore : '',
            text: String((r && r.text) || name).trim(),
        });
    }
    return out;
}

class TasEdp extends utils.Adapter {
    constructor(options) {
        super({ ...options, name: 'tas-edp' });
        this.panel = null;
        this.messages = [];
        this.timers = new Map();
        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    async onReady() {
        const c = this.config;
        await this.setStateAsync('info.connection', false, true);
        if (!c.host) {
            this.log.warn('Keine Adresse der TAS-Link eingetragen');
            return;
        }
        if (c.useEncryption && !/^[0-9a-fA-F]{32}$/.test(String(c.key || '').replace(/\s+/g, ''))) {
            this.log.error('Verschlüsselung ist angehakt, aber der Schlüssel hat keine 32 Hex-Zeichen');
            return;
        }
        this.messages = cleanMessages(c.messages, this.log);
        await this.createMessageObjects();

        const areaIds = [...new Set([1, ...this.messages.map(m => m.area)])].sort((a, b) => a - b);
        const areaNames = {};
        for (const r of Array.isArray(c.areas) ? c.areas : []) {
            if (r && Number(r.id) > 0) {
                areaNames[Number(r.id)] = String(r.name || '').trim();
            }
        }
        this.panel = new EdpPanel({
            host: c.host,
            port: Number(c.port) || 50000,
            panelId: Number(c.panelId) || 1000,
            receiverId: Number(c.receiverId) || 1001,
            key: c.useEncryption ? c.key : null,
            pollMs: Math.max(2, Number(c.pollInterval) || 10) * 1000,
            info: {
                type: c.panelType || 'SPC4000',
                variant: c.variant || '4300',
                version: c.firmware || '3.15.0',
                sn: c.serial || '',
            },
            areas: areaIds.map(id => ({ id, name: areaNames[id] || `Bereich ${id}` })),
            zones: this.messages.filter(m => m.zone > 0).map(m => ({ id: m.zone, name: m.name, area: m.area })),
            log: this.log,
        });
        this.panel.on('connected', () => this.setState('info.connection', true, true));
        this.panel.on('disconnected', () => this.setState('info.connection', false, true));
        this.panel.on('request', text => this.setState('info.lastRequest', String(text).slice(0, 200), true));
        this.panel.start();
        this.subscribeStates('messages.*');
        this.subscribeStates('send');
        this.log.info(`${this.messages.length} Meldung(en), TAS-Link ${c.host}:${Number(c.port) || 50000}`);
    }

    async createMessageObjects() {
        const keep = new Set(this.messages.map(m => m.id));
        const existing = await this.getChannelsOfAsync('messages').catch(() => []);
        for (const ch of existing || []) {
            const id = ch._id.split('.').pop();
            if (!keep.has(id)) {
                await this.delObjectAsync(`messages.${id}`, { recursive: true });
            }
        }
        for (const m of this.messages) {
            const base = `messages.${m.id}`;
            await this.extendObjectAsync(base, {
                type: 'channel',
                common: { name: m.name, desc: `${m.code}${m.restore ? '/' + m.restore : ''} Zone ${m.zone} Bereich ${m.area}` },
                native: { code: m.code, restore: m.restore, zone: m.zone, area: m.area },
            });
            await this.extendObjectAsync(`${base}.trigger`, {
                type: 'state',
                common: {
                    name: m.restore ? 'Auslösen (mit Rückstellung danach)' : 'Auslösen',
                    type: 'boolean',
                    role: 'button',
                    read: false,
                    write: true,
                },
                native: {},
            });
            await this.extendObjectAsync(`${base}.active`, {
                type: 'state',
                common: {
                    name: m.restore ? 'Aktiv (true = auslösen, false = rückstellen)' : 'Aktiv (true = auslösen)',
                    type: 'boolean',
                    role: 'switch',
                    read: true,
                    write: true,
                    def: false,
                },
                native: {},
            });
            await this.extendObjectAsync(`${base}.lastSent`, {
                type: 'state',
                common: { name: 'Zuletzt von der TAS-Link bestätigt', type: 'string', role: 'text', read: true, write: false },
                native: {},
            });
        }
    }

    async send(m, code, from) {
        const label = `${m ? m.name : 'Direkt'}: ${code}`;
        this.log.info(`Sende ${label} (Zone ${m ? m.zone : '?'})${from ? ` - von ${from}` : ''}`);
        try {
            await this.panel.sendEvent({ code, address: m.zone, text: m.text });
            const when = new Date().toLocaleString('de-AT');
            await this.setStateAsync('info.lastSent', `${when} ${label}`, true);
            await this.setStateAsync('info.lastError', '', true);
            if (m && m.id) {
                await this.setStateAsync(`messages.${m.id}.lastSent`, `${when} ${code}`, true);
            }
            return true;
        } catch (err) {
            this.log.warn(`${label} nicht übertragen: ${err.message}`);
            await this.setStateAsync('info.lastError', `${label}: ${err.message}`, true);
            return false;
        }
    }

    async onStateChange(id, state) {
        if (!state || state.ack || !this.panel) {
            return;
        }
        const local = id.slice(this.namespace.length + 1);
        if (local === 'send') {
            await this.sendRaw(state);
            return;
        }
        const parts = local.split('.');
        const m = this.messages.find(x => x.id === parts[1]);
        if (!m) {
            return;
        }
        if (parts[2] === 'trigger' && state.val) {
            clearTimeout(this.timers.get(m.id));
            const ok = await this.send(m, m.code, state.from);
            if (ok && m.restore) {
                const sec = Math.max(1, Number(this.config.pulseSec) || 5);
                this.timers.set(
                    m.id,
                    setTimeout(() => {
                        this.timers.delete(m.id);
                        this.send(m, m.restore, 'automatische Rückstellung');
                    }, sec * 1000),
                );
            }
        } else if (parts[2] === 'active') {
            clearTimeout(this.timers.get(m.id));
            const on = !!state.val;
            if (!on && !m.restore) {
                await this.setStateAsync(local, false, true);
                return;
            }
            const ok = await this.send(m, on ? m.code : m.restore, state.from);
            if (ok) {
                await this.setStateAsync(local, on, true);
            }
        }
    }

    /** send = JSON {code, zone, text} or "BA 5 Text". */
    async sendRaw(state) {
        let ev = null;
        const v = String(state.val || '').trim();
        try {
            const j = JSON.parse(v);
            ev = { code: String(j.code || '').toUpperCase(), zone: Number(j.zone || 0), text: j.text || '' };
        } catch {
            const m = /^([A-Za-z]{2})\s+(\d+)\s*(.*)$/.exec(v);
            if (m) {
                ev = { code: m[1].toUpperCase(), zone: Number(m[2]), text: m[3] };
            }
        }
        if (!ev || !validCode(ev.code) || !Number.isInteger(ev.zone) || ev.zone < 0) {
            this.log.warn(`send: "${v}" nicht verstanden (z. B. {"code":"BA","zone":5,"text":"Test"} oder "BA 5 Test")`);
            return;
        }
        if (await this.send({ name: 'Direkt', zone: ev.zone, text: ev.text }, ev.code, state.from)) {
            await this.setStateAsync('send', v, true);
        }
    }

    onUnload(callback) {
        try {
            for (const t of this.timers.values()) {
                clearTimeout(t);
            }
            if (this.panel) {
                this.panel.stop();
            }
        } finally {
            callback();
        }
    }
}

if (require.main !== module) {
    module.exports = options => new TasEdp(options);
} else {
    new TasEdp();
}
module.exports.cleanMessages = cleanMessages;
