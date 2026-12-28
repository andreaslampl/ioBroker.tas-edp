'use strict';

// The adapter (stubbed adapter-core) reports to a fake TAS-Link: the EDP
// receiver from ioBroker.spc-edp, which queries info / zone_status like a
// receiver may and acknowledges events.

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { EventEmitter } = require('node:events');
const { EdpServer } = require('./fake-tas');
const { siaPayload } = require('../lib/panel');

const silent = { debug() {}, info() {}, warn() {}, error() {} };

class FakeAdapter extends EventEmitter {
    constructor(options) {
        super();
        this.namespace = `${options.name}.0`;
        this.config = FakeAdapter.config;
        this.states = {};
        this.objects = {};
        this.warnings = [];
        this.log = { debug() {}, info() {}, warn: m => this.warnings.push(m), error: m => this.warnings.push(m) };
    }
    async setStateAsync(id, val, ack) {
        this.states[id] = { val, ack };
    }
    setState(id, val, ack) {
        this.states[id] = { val, ack };
    }
    async extendObjectAsync(id, obj) {
        this.objects[id] = obj;
    }
    async getChannelsOfAsync() {
        return [{ _id: `${this.namespace}.messages.alt` }];
    }
    async delObjectAsync(id) {
        delete this.objects[id];
        this.deleted = (this.deleted || []).concat(id);
    }
    subscribeStates() {}
    /** like js-controller: a write from outside */
    write(id, val) {
        return this.onStateChange(`${this.namespace}.${id}`, { val, ack: false, from: 'system.adapter.test.0' });
    }
}

const origLoad = Module._load;
Module._load = function (request, ...rest) {
    if (request === '@iobroker/adapter-core') {
        return { Adapter: FakeAdapter };
    }
    return origLoad.call(this, request, ...rest);
};
const create = require('../main');

const until = async (cond, ms = 4000) => {
    const end = Date.now() + ms;
    while (!cond()) {
        if (Date.now() > end) {
            throw new Error('timeout waiting for condition');
        }
        await new Promise(r => setTimeout(r, 20));
    }
};

test('SIA payload looks like the SPC', () => {
    const p = siaPayload(1000, { code: 'BA', address: 5, text: 'Tür [Flur]' }, new Date(2026, 11, 28, 9, 5, 3));
    assert.equal(p.toString('latin1'), 'E2[#1000|09050328122026|BA|5|Tür  Flur ||0]');
});

test('message table is validated', () => {
    const warn = [];
    const m = create.cleanMessages(
        [
            { name: 'SMS Haus', zone: 3, code: 'ba', restore: 'br' },
            { name: 'SMS Haus', zone: 4, code: 'PA', restore: '' },
            { name: 'kaputt', zone: 1, code: 'BAD' },
            { name: '', zone: 1, code: 'BA' },
        ],
        { warn: t => warn.push(t) },
    );
    assert.deepEqual(m.map(x => [x.id, x.code, x.restore, x.zone]), [
        ['sms_haus', 'BA', 'BR', 3],
        ['sms_haus_2', 'PA', '', 4],
    ]);
    assert.equal(warn.length, 1);
});

for (const encrypted of [false, true]) {
    test(`adapter reports to the TAS-Link (${encrypted ? 'encrypted' : 'plain'})`, async t => {
        const key = encrypted ? '00112233445566778899aabbccddeeff' : '';
        const tas = new EdpServer({ receiverId: 1001, key: key || null, bind: '127.0.0.1', port: 0, log: silent });
        const addr = await tas.listen();
        t.after(() => tas.close());
        const events = [];
        let session = null;
        tas.on('session', s => {
            session = s;
            s.on('event', e => events.push(e));
        });
        FakeAdapter.config = {
            host: '127.0.0.1',
            port: addr.port,
            panelId: 1000,
            receiverId: 1001,
            useEncryption: encrypted,
            key,
            pollInterval: 2,
            pulseSec: 1,
            serial: '4711',
            areas: [{ id: 2, name: 'Garage' }],
            messages: [
                { name: 'SMS Einbruch', area: 1, zone: 3, code: 'BA', restore: 'BR', text: 'Einbruch Halle' },
                { name: 'Garage Störung', area: 2, zone: 7, code: 'YT', restore: '' },
            ],
        };
        const a = create({});
        t.after(() => new Promise(r => a.onUnload(r)));
        await a.onReady();
        assert.deepEqual(a.deleted, ['messages.alt']);
        assert.ok(a.objects['messages.sms_einbruch.trigger']);
        await until(() => a.states['info.connection'] && a.states['info.connection'].val === true);
        await until(() => session && session.ready);
        assert.equal(session.panelId, 1000);

        // the receiver may query the "panel"
        const info = await session.xmlCommand('info');
        assert.deepEqual(info.INFO[0], { TYPE: 'SPC4000', VARIANT: '4300', VERSION: '3.15.0', SN: '4711' });
        const zones = await session.xmlCommand('zone_status');
        assert.deepEqual(zones.ZONE_STATUS.map(z => [z.ID, z.ZONE_NAME, z.AREA]), [
            ['3', 'SMS Einbruch', '1'],
            ['7', 'Garage Störung', '2'],
        ]);
        const areas = await session.xmlCommand('area_status');
        assert.deepEqual(areas.AREA_STATUS.map(x => [x.ID, x.NAME]), [
            ['1', 'Bereich 1'],
            ['2', 'Garage'],
        ]);
        await assert.rejects(session.areaCommand(0x02, 1), /not permitted/);

        // button: alarm, then restore after pulseSec
        await a.write('messages.sms_einbruch.trigger', true);
        await until(() => events.length >= 1);
        assert.equal(events[0].code, 'BA');
        assert.equal(events[0].address, '3');
        assert.equal(events[0].description, 'Einbruch Halle');
        assert.equal(events[0].panelId, 1000);
        assert.match(a.states['messages.sms_einbruch.lastSent'].val, /BA$/);
        await until(() => events.length >= 2);
        assert.equal(events[1].code, 'BR');

        // switch without restore: true sends, false only confirms
        await a.write('messages.garage_stoerung.active', true);
        await until(() => events.length >= 3);
        assert.equal(events[2].code, 'YT');
        assert.equal(a.states['messages.garage_stoerung.active'].val, true);
        await a.write('messages.garage_stoerung.active', false);
        assert.equal(a.states['messages.garage_stoerung.active'].val, false);

        // direct send
        await a.write('send', 'PA 9 Überfall Kasse');
        await until(() => events.length >= 4);
        assert.deepEqual([events[3].code, events[3].address, events[3].description], ['PA', '9', 'Überfall Kasse']);
        await a.write('send', 'Quatsch');
        assert.ok(a.warnings.some(w => /nicht verstanden/.test(w)));
        assert.equal(events.length, 4);
    });
}

test('connection lost: event waits and is sent after the reconnect', async t => {
    const tas = new EdpServer({ receiverId: 1001, key: null, bind: '127.0.0.1', port: 0, log: silent });
    const addr = await tas.listen();
    t.after(() => tas.close());
    const events = [];
    tas.on('session', s => s.on('event', e => events.push(e)));
    FakeAdapter.config = {
        host: '127.0.0.1',
        port: addr.port,
        pollInterval: 2,
        messages: [{ name: 'Test', zone: 1, code: 'UA', restore: 'UR' }],
    };
    const a = create({});
    t.after(() => new Promise(r => a.onUnload(r)));
    await a.onReady();
    await until(() => a.states['info.connection'] && a.states['info.connection'].val === true);
    for (const s of tas.sessions) {
        s.close();
    }
    await until(() => a.states['info.connection'].val === false);
    const sent = a.write('messages.test.active', true);
    await until(() => a.states['info.connection'].val === true, 8000);
    await sent;
    assert.equal(events.length, 1);
    assert.equal(events[0].code, 'UA');
    assert.equal(a.states['messages.test.active'].val, true);
});
