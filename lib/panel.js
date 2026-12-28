'use strict';

/*
 * EDP "panel" side: ioBroker plays a Vanderbilt SPC towards an EDP receiver
 * (here: a TAS-Link IV with the system interface "VANDERBILT (SPC)").
 *
 *   we -> HELLO (1.2)          receiver -> HELLO_ACK (1.3, echo)
 *   we -> POLL every ~10 s     receiver -> POLL_ACK (1.1, echo)
 *   we -> SIA event (2.0)      receiver -> EVENT_ACK (2.1, echo)
 *   receiver -> XML query (10.0)       we -> reply (10.1): info, area_status, zone_status
 *   receiver -> area command (4.0)     we -> reply (4.2) 0xFB (not permitted)
 *
 * The SPC side of EDP is the reverse of lib/session.js in ioBroker.spc-edp;
 * frame format from spcedp by Ian Duffy (MIT). What the TAS-Link expects beyond
 * that (queries, throttling) is not documented - every unexpected frame is logged.
 */

const net = require('node:net');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const edp = require('./edp');

const ACK_TIMEOUT = 10000;
const SEND_TRIES = 3;
const BACKOFF_MIN = 2000;
const BACKOFF_MAX = 60000;
const MAX_QUEUE = 200;

function escapeXml(v) {
    return String(v === undefined || v === null ? '' : v)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

/** Panel-local time as HHMMSSDDMMYYYY. */
function siaTime(d = new Date()) {
    const p = n => String(n).padStart(2, '0');
    return `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}${p(d.getDate())}${p(d.getMonth() + 1)}${d.getFullYear()}`;
}

/** SIA codes are two capital letters (BA, BR, FA, ...). */
function validCode(code) {
    return /^[A-Z]{2}$/.test(String(code || ''));
}

/** Text for the SIA payload: no brackets / control characters (they end the envelope). */
function cleanText(t) {
    return String(t === undefined || t === null ? '' : t)
        .replace(/[\x00-\x1f\]\[]/g, ' ')
        .slice(0, 64);
}

/** E2[#<panel>|<HHMMSSDDMMYYYY>|<code>|<address>|<description>|<extra>|<vid>] as latin1 bytes. */
function siaPayload(panelId, ev, now) {
    const text = `E2[#${panelId}|${siaTime(now)}|${ev.code}|${ev.address}|${cleanText(ev.text)}|${cleanText(ev.extra)}|0]`;
    return Buffer.from(text, 'latin1');
}

class EdpPanel extends EventEmitter {
    /**
     * @param {object} o
     * @param {string} o.host receiver address
     * @param {number} o.port receiver TCP port
     * @param {number} o.panelId our EDP ID (source)
     * @param {number} o.receiverId receiver EDP ID (destination)
     * @param {string|Buffer|null} [o.key] AES key (32 hex digits)
     * @param {number} [o.pollMs]
     * @param {{type:string, variant:string, version:string, sn:string}} o.info
     * @param {{id:number, name:string, mode?:number}[]} [o.areas]
     * @param {{id:number, name:string, area:number, type?:number, input?:number}[]} [o.zones]
     * @param {object} o.log
     */
    constructor(o) {
        super();
        this.o = { pollMs: 10000, areas: [], zones: [], ...o };
        this.key = edp.normaliseKey(o.key);
        this.log = o.log;
        this.sock = null;
        this.decoder = null;
        this.connected = false;
        this.stopped = true;
        this.backoff = BACKOFF_MIN;
        this.seq = crypto.randomBytes(4).readUInt32LE(0) & 0x7fffffff;
        this.pending = new Map();
        this.queue = [];
        this.sending = false;
        this.pollTimer = null;
        this.retryTimer = null;
        this.helloTimer = null;
        this.lastRx = 0;
        this.unknownLogged = new Set();
    }

    start() {
        this.stopped = false;
        this._connect();
    }

    stop() {
        this.stopped = true;
        clearTimeout(this.retryTimer);
        this._drop('stopped');
        for (const item of this.queue) {
            item.reject(new Error('Adapter wird beendet'));
        }
        this.queue = [];
    }

    _nextSeq() {
        this.seq = (this.seq + 1) >>> 0;
        return this.seq;
    }

    _connect() {
        if (this.stopped) {
            return;
        }
        const { host, port } = this.o;
        this.log.debug(`EDP: connecting to ${host}:${port}`);
        const sock = net.connect({ host, port });
        this.sock = sock;
        this.decoder = new edp.FrameDecoder(this.key, this.log);
        sock.setNoDelay(true);
        sock.setTimeout(ACK_TIMEOUT);
        sock.once('connect', () => {
            sock.setTimeout(0);
            this.log.info(`EDP: TCP connection to ${host}:${port} open, sending HELLO as panel ${this.o.panelId}`);
            this.lastRx = Date.now();
            this._send({ major: edp.Major.SESSION, minor: edp.Minor.HELLO, payload: crypto.randomBytes(8) });
            this.helloTimer = setTimeout(() => {
                this.log.warn(
                    `EDP: no HELLO answer from ${host}:${port} within ${ACK_TIMEOUT / 1000} s` +
                        (this.key ? ' (key / receiver ID right?)' : ' (encryption, receiver ID or licence "Systemschnittstelle VANDERBILT (SPC)"?)'),
                );
                this._drop('no hello ack');
            }, ACK_TIMEOUT);
        });
        sock.on('data', d => this._onData(d));
        sock.on('timeout', () => {
            this.log.warn(`EDP: ${host}:${port} does not answer (connect timeout)`);
            this._drop('timeout');
        });
        sock.on('error', err => {
            this.log.warn(`EDP: ${host}:${port}: ${explain(err)}`);
        });
        sock.on('close', () => this._drop('closed'));
    }

    _drop(reason) {
        clearTimeout(this.helloTimer);
        clearInterval(this.pollTimer);
        this.pollTimer = null;
        for (const p of this.pending.values()) {
            clearTimeout(p.timer);
            p.reject(new Error('Verbindung getrennt'));
        }
        this.pending.clear();
        if (this.sock) {
            const s = this.sock;
            this.sock = null;
            s.removeAllListeners('close');
            s.destroy();
        }
        if (this.connected) {
            this.connected = false;
            this.log.info(`EDP: connection closed (${reason})`);
            this.emit('disconnected', reason);
        }
        if (!this.stopped) {
            clearTimeout(this.retryTimer);
            this.retryTimer = setTimeout(() => this._connect(), this.backoff);
            this.backoff = Math.min(this.backoff * 2, BACKOFF_MAX);
        }
    }

    _send(frame) {
        if (!this.sock) {
            return null;
        }
        const sequence = frame.sequence === undefined ? this._nextSeq() : frame.sequence;
        const wire = edp.encodeFrame(
            { ...frame, sequence, srcId: this.o.panelId, dstId: this.o.receiverId, flags: 0 },
            this.key,
        );
        this.log.debug(`EDP tx ${frame.major}.${frame.minor} seq ${sequence}: ${wire.toString('hex')}`);
        this.sock.write(wire);
        return sequence;
    }

    /** Send and wait for the echo ack (same major, given minor, same sequence). */
    _request(frame, ackMinor) {
        return new Promise((resolve, reject) => {
            const sequence = this._send(frame);
            if (sequence === null) {
                reject(new Error('nicht verbunden'));
                return;
            }
            const key = `${frame.major}.${ackMinor}.${sequence}`;
            const timer = setTimeout(() => {
                this.pending.delete(key);
                reject(new Error(`keine Bestätigung innerhalb ${ACK_TIMEOUT / 1000} s`));
            }, ACK_TIMEOUT);
            this.pending.set(key, { resolve, reject, timer });
        });
    }

    _onData(data) {
        this.log.debug(`EDP rx ${data.length} bytes: ${data.subarray(0, 64).toString('hex')}`);
        let frames;
        try {
            frames = this.decoder.feed(data);
        } catch (err) {
            this.log.error(
                err instanceof edp.EncryptionRequired
                    ? 'EDP: the receiver answers encrypted but no key is set - tick encryption and enter the key'
                    : `EDP: ${err.message}`,
            );
            this._drop('decode error');
            return;
        }
        for (const f of frames) {
            try {
                this._dispatch(f);
            } catch (err) {
                this.log.warn(`EDP: error handling frame ${f.major}.${f.minor}: ${err.message}`);
            }
        }
    }

    _dispatch(f) {
        this.lastRx = Date.now();
        const key = `${f.major}.${f.minor}.${f.sequence}`;
        const p = this.pending.get(key);
        if (p) {
            this.pending.delete(key);
            clearTimeout(p.timer);
            p.resolve(f);
            return;
        }
        if (f.major === edp.Major.SESSION && f.minor === edp.Minor.HELLO_ACK) {
            this._onHelloAck(f);
            return;
        }
        if (f.major === edp.Major.SESSION && f.minor === edp.Minor.POLL_ACK) {
            return;
        }
        if (f.major === edp.Major.XML_CMD && f.minor === edp.Minor.REQUEST) {
            this._onXml(f);
            return;
        }
        if (f.major === edp.Major.BINARY_CMD && f.minor === edp.Minor.REQUEST) {
            this.log.info(`EDP: receiver sent a command (major 4) ${f.payload.toString('hex')} - refused (not permitted)`);
            this.emit('request', `Befehl ${f.payload.toString('hex')} (abgelehnt)`);
            this._send({ major: edp.Major.BINARY_CMD, minor: edp.Minor.BINARY_REPLY, sequence: f.sequence, payload: Buffer.from([0xfb]) });
            return;
        }
        const id = `${f.major}.${f.minor}`;
        if (!this.unknownLogged.has(id)) {
            this.unknownLogged.add(id);
            this.log.info(`EDP: unknown frame ${id} from the receiver: ${f.payload.toString('hex')} ("${edp.decodeText(f.payload)}")`);
        }
        this.emit('request', `unbekannt ${id}`);
    }

    _onHelloAck(f) {
        clearTimeout(this.helloTimer);
        if (f.srcId !== this.o.receiverId) {
            this.log.warn(`EDP: receiver answers with ID ${f.srcId}, configured is ${this.o.receiverId}`);
        }
        this.backoff = BACKOFF_MIN;
        this.connected = true;
        this.log.info(`EDP: receiver ${f.srcId} accepted HELLO - connected`);
        this.emit('connected');
        clearInterval(this.pollTimer);
        this.pollTimer = setInterval(() => this._poll(), this.o.pollMs);
        this._poll();
        this._pump();
    }

    _poll() {
        if (!this.connected) {
            return;
        }
        if (Date.now() - this.lastRx > this.o.pollMs * 3 + ACK_TIMEOUT) {
            this.log.warn('EDP: receiver silent for too long - reconnecting');
            this._drop('silent');
            return;
        }
        this._send({ major: edp.Major.SESSION, minor: edp.Minor.POLL, payload: crypto.randomBytes(8) });
    }

    _onXml(f) {
        const body = edp.decodeText(f.payload.subarray(1));
        const m = /ID\s*=\s*"([^"]*)"/i.exec(body);
        const cmd = m ? m[1].toLowerCase() : '';
        let xml;
        if (cmd === 'info') {
            const i = this.o.info;
            xml = `<COMMAND_REPLY><INFO TYPE="${escapeXml(i.type)}" VARIANT="${escapeXml(i.variant)}" VERSION="${escapeXml(i.version)}" SN="${escapeXml(i.sn)}" /></COMMAND_REPLY>`;
        } else if (cmd === 'area_status') {
            xml = `<COMMAND_REPLY><AREA_STATUS>${this.o.areas
                .map(a => `<AREA ID="${a.id}" NAME="${escapeXml(a.name)}" MODE="${a.mode || 0}" />`)
                .join('')}</AREA_STATUS></COMMAND_REPLY>`;
        } else if (cmd === 'zone_status') {
            xml = `<COMMAND_REPLY><ZONE_STATUS>${this.o.zones
                .map(z => `<ZONE ID="${z.id}" ZONE_NAME="${escapeXml(z.name)}" TYPE="${z.type || 0}" AREA="${z.area}" INPUT="${z.input || 0}" STATUS="0" />`)
                .join('')}</ZONE_STATUS></COMMAND_REPLY>`;
        } else {
            xml = '<COMMAND_REPLY></COMMAND_REPLY>';
        }
        this.log.info(`EDP: receiver asked "${body.trim()}"${cmd && xml.length > 40 ? '' : ' - unknown, answered empty'}`);
        this.emit('request', body.trim());
        // Replies are small; send them as one fragment (marker 0x01).
        this._send({
            major: edp.Major.XML_CMD,
            minor: edp.Minor.REPLY,
            sequence: f.sequence,
            payload: Buffer.concat([Buffer.from([0x01]), Buffer.from(xml, 'latin1')]),
        });
    }

    /**
     * Queue an SIA event; resolves when the receiver acknowledged it.
     *
     * @param {{code:string, address:number|string, text?:string, extra?:string}} ev
     */
    sendEvent(ev) {
        if (!validCode(ev.code)) {
            return Promise.reject(new Error(`ungültiger SIA-Code "${ev.code}" (zwei Großbuchstaben, z. B. BA)`));
        }
        if (this.queue.length >= MAX_QUEUE) {
            return Promise.reject(new Error('zu viele Meldungen in der Warteschlange'));
        }
        return new Promise((resolve, reject) => {
            this.queue.push({ ev, resolve, reject, tries: 0 });
            this._pump();
        });
    }

    get queued() {
        return this.queue.length;
    }

    async _pump() {
        if (this.sending) {
            return;
        }
        this.sending = true;
        try {
            while (this.queue.length && this.connected) {
                const item = this.queue[0];
                item.tries++;
                try {
                    await this._request(
                        { major: edp.Major.EVENT, minor: edp.Minor.EVENT_PUSH, payload: siaPayload(this.o.panelId, item.ev) },
                        edp.Minor.EVENT_ACK,
                    );
                    this.queue.shift();
                    item.resolve();
                } catch (err) {
                    if (item.tries >= SEND_TRIES) {
                        this.queue.shift();
                        item.reject(err);
                    } else if (this.connected) {
                        this.log.warn(`EDP: event ${item.ev.code} ${item.ev.address}: ${err.message}, retrying`);
                    }
                }
            }
        } finally {
            this.sending = false;
        }
    }
}

function explain(err) {
    switch (err.code) {
        case 'ECONNREFUSED':
            return 'connection refused - is the IP-GMA interface (GMA SPC) with this TCP port active in the TAS-Link?';
        case 'EHOSTUNREACH':
        case 'ENETUNREACH':
            return 'not reachable (network / firewall)';
        case 'ETIMEDOUT':
            return 'timeout (firewall drops packets?)';
        case 'ECONNRESET':
            return 'connection reset by the receiver';
        default:
            return err.message;
    }
}

module.exports = { EdpPanel, siaPayload, siaTime, validCode, cleanText };
