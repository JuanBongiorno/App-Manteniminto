const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
const appScript = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].pop()[1];

function createHarness({queue, cache, insertError = null, updateError = null, remoteData = []}) {
    const storage = new Map([
        ['sync_queue', queue],
        ['cache_pedidos', cache]
    ]);
    const updateCalls = [];
    const elements = {};

    const supabaseClient = {
        from(table) {
            assert.equal(table, 'pedidos');
            return {
                select() {
                    return {
                        order: async () => ({data: remoteData, error: null})
                    };
                },
                insert(rows) {
                    return {
                        select() {
                            return {
                                single: async () => ({
                                    data: {...rows[0], id: 501},
                                    error: insertError
                                })
                            };
                        }
                    };
                },
                update(values) {
                    return {
                        eq(_column, id) {
                            updateCalls.push({id, values});
                            return {
                                select() {
                                    return {
                                        maybeSingle: async () => ({data: updateError ? null : {id}, error: updateError})
                                    };
                                }
                            };
                        }
                    };
                }
            };
        },
        storage: {
            from() {
                return {
                    upload: async () => ({error: null}),
                    getPublicUrl(name) {
                        return {data: {publicUrl: name}};
                    }
                };
            }
        }
    };

    const localforage = {
        config() {},
        async getItem(key) {
            return storage.get(key) || null;
        },
        async setItem(key, value) {
            storage.set(key, value);
            return value;
        }
    };

    const context = {
        supabase: {createClient: () => supabaseClient},
        localforage,
        window: {},
        navigator: {onLine: true},
        document: {
            getElementById(id) {
                return elements[id] || (elements[id] = {style: {}, innerText: '', title: '', value: '', innerHTML: '', appendChild() {}});
            },
            createElement() { return {style: {}, appendChild() {}}; }
        },
        console: {log() {}, warn() {}, error() {}},
        fetch: async () => ({blob: async () => ({})})
    };

    const appContext = vm.createContext(context);
    vm.runInContext(appScript, appContext);
    appContext.testPedidos = cache;
    vm.runInContext('pedidos = testPedidos', appContext);
    delete appContext.testPedidos;
    return {context: appContext, storage, updateCalls, elements};
}

test('creates an offline order before uploading its queued closure', async () => {
    const localId = 'local-order-1';
    const order = {
        dispenser_id: 'TEST-1',
        cliente_usuario: 'Prueba',
        estado: 'AMARILLO',
        local_id: localId
    };
    const closure = {
        id: null,
        local_id: localId,
        tech_foto_base64: 'foto',
        tech_firma_base64: 'firma',
        foto_nombre: 'foto.png',
        firma_nombre: 'firma.png',
        tech_obs: 'Prueba',
        tech_acciones: 'Prueba',
        tech_responsable: 'Tecnico de prueba',
        fecha_reparacion: '2026-11-27',
        tecnico: 'GAMBOA',
        estado: 'VERDE'
    };
    const harness = createHarness({
        queue: [
            {tipo: 'NUEVO_PEDIDO', data: {dispenser_id: 'TEST-1'}, local_id: localId, intentos: 0},
            {tipo: 'CIERRE_TECNICO', data: closure, local_id: localId, intentos: 0}
        ],
        cache: [order]
    });

    await harness.context.procesarColaSync();

    assert.equal(harness.storage.get('sync_queue').length, 0);
    assert.equal(harness.updateCalls.length, 1);
    assert.equal(harness.updateCalls[0].id, 501);
    assert.equal(harness.storage.get('cache_pedidos')[0].id, 501);
    assert.equal(harness.storage.get('cache_pedidos')[0].estado, 'VERDE');
    assert.equal(harness.storage.get('cache_pedidos')[0].tech_acciones, 'Prueba');
});

test('keeps the offline solution visible if upload fails and stale cloud data reloads', async () => {
    const localId = 'local-order-with-failed-close';
    const closure = {
        id: null,
        local_id: localId,
        tech_foto_base64: 'foto',
        tech_firma_base64: 'firma',
        foto_nombre: 'foto-pendiente.png',
        firma_nombre: 'firma-pendiente.png',
        tech_obs: 'Solución guardada offline',
        tech_acciones: 'Reparación realizada',
        tech_responsable: 'Técnico de prueba',
        fecha_reparacion: '2026-11-27',
        tecnico: 'GAMBOA',
        estado: 'VERDE'
    };
    const harness = createHarness({
        queue: [
            {tipo: 'NUEVO_PEDIDO', data: {dispenser_id: 'TEST-3'}, local_id: localId, intentos: 0},
            {tipo: 'CIERRE_TECNICO', data: closure, local_id: localId, intentos: 0}
        ],
        cache: [{id: null, local_id: localId, dispenser_id: 'TEST-3', estado: 'VERDE', tech_acciones: closure.tech_acciones}],
        updateError: new Error('subida temporalmente fallida'),
        remoteData: [{id: 501, dispenser_id: 'TEST-3', estado: 'AMARILLO'}]
    });

    await harness.context.procesarColaSync();
    assert.equal(harness.storage.get('sync_queue').length, 1);
    assert.equal(harness.storage.get('cache_pedidos')[0].estado, 'VERDE');

    await harness.context.cargarPedidos();

    const pedido = harness.storage.get('cache_pedidos')[0];
    assert.equal(pedido.estado, 'VERDE');
    assert.equal(pedido.tech_acciones, 'Reparación realizada');
    assert.equal(pedido.tech_obs, 'Solución guardada offline');
    assert.match(harness.elements['sync-status'].innerText, /guardar solución en el pedido/);
});

test('keeps a failed operation in the queue for a later retry', async () => {
    const harness = createHarness({
        queue: [{
            tipo: 'NUEVO_PEDIDO',
            data: {dispenser_id: 'TEST-2'},
            local_id: 'local-order-2',
            intentos: 4
        }],
        cache: [{dispenser_id: 'TEST-2', local_id: 'local-order-2'}],
        insertError: new Error('red no disponible')
    });

    await harness.context.procesarColaSync();

    const queue = harness.storage.get('sync_queue');
    assert.equal(queue.length, 1);
    assert.equal(queue[0].intentos, 5);
    assert.equal(queue[0].ultimo_error, 'crear pedido en la nube: red no disponible');
    assert.ok(queue[0].next_retry_at > Date.now());
    assert.match(harness.elements['sync-status'].innerText, /Error al sincronizar: crear pedido en la nube/);
});