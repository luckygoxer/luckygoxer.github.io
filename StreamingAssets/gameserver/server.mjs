// server.mjs
import { createServer } from 'node:http';
import { Server } from 'socket.io';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import mime from 'mime-types';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const port = parseInt(process.env.PORT || '3000', 10);
const publicDir = path.join(__dirname, 'public');

const activeUsers = new Map();

let controlHtml = null;
let designHtml = null;

try {
    controlHtml = fs.readFileSync(path.join(publicDir, 'control.html'), 'utf-8');
    designHtml = fs.readFileSync(path.join(publicDir, 'design.html'), 'utf-8');
    console.log('HTML files loaded successfully');
} catch (err) {
    console.error('Failed to load HTML files:', err.message);
}

//web server
const httpServer = createServer((req, res) => {
    const urlPath = req.url.split('?')[0];
    if (urlPath === '/game' || urlPath === '/control.html') {
        if (!controlHtml) {
            res.statusCode = 500;
            res.end('Server configuration error');
            return;
        }
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/html');
        res.setHeader('Cache-Control', 'no-store');
        res.end(controlHtml);
    }
    else if (urlPath === '/' || urlPath === '/design.html') {
        if (!designHtml) {
            res.statusCode = 500;
            res.end('Server configuration error');
            return;
        }
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/html');
        res.setHeader('Cache-Control', 'no-store');
        res.end(designHtml);
    }
    else {
        let filePath = path.join(publicDir, req.url);

        if (!path.resolve(filePath).startsWith(publicDir)) {
            res.statusCode = 403;
            res.end('Forbidden');
            return;
        }

        fs.stat(filePath, (err, stats) => {
            if (err || !stats.isFile()) {
                res.statusCode = 404;
                res.end('Not found');
                return;
            }

            const ext = path.extname(filePath).toLowerCase();
            const contentType = mime.lookup(ext) || 'application/octet-stream';

            res.statusCode = 200;
            res.setHeader('Content-Type', contentType);

            fs.createReadStream(filePath).pipe(res);
        });
    }
});

//game server
const io = new Server(httpServer, {
    cors: { origin: '*' },
    pingInterval: 25000,
    pingTimeout: 60000,
    connectTimeout: 20000,
    transports: ['websocket', 'polling'],
});

const loopLag = monitorEventLoopDelay({ resolution: 20 });
loopLag.enable();

//debugs
setInterval(() => {
    const maxMs = loopLag.max / 1e6;
    if (maxMs > 100) {
        console.log(`EVENT LOOP LAG max=${maxMs.toFixed(0)}ms mean=${(loopLag.mean / 1e6).toFixed(0)}ms`);
    }
    loopLag.reset();
}, 1000);


process.on('uncaughtException', (err) => {
    console.error('UNCAUGHT EXCEPTION — process continuing:', err);
});

//debugs
let inputCount = 0;
setInterval(() => {
    if (inputCount > 0) console.log(`inputs/sec: ${inputCount}`);
    inputCount = 0;
}, 1000);

io.on('connection', (socket) => {
    var useEncoders = true;

    console.log('connect', socket.id, 'transport:', socket.conn.transport.name);

    socket.on('registerUnity', () => {
        socket.join("Unity");
        console.log('Unity registered:', socket.id);
    });

    socket.on('damaged', (id) => {
        const sid = activeUsers.get(id) ?? id;
        const target = io.sockets.sockets.get(sid);
        if (target) {
           target.emit('damaging', id);
        } else {
            console.log('cannot damage player', id);
        }
    });

    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    socket.on('activate', async(id) => {
        await sleep(500);

        const sid = activeUsers.get(id) ?? id;
        const target = io.sockets.sockets.get(sid);
        if (target) {
           target.emit('activate', id);
        } else {
            console.log('activate this player', id);
        }
    });

    socket.on('join', (base, wings, thrust, bc, wc, tc) => {
        const userID = generateUserID();
        activeUsers.set(userID, socket.id);

        console.log("New User joined " + userID);

        socket.emit('joined', {
            success: true,
            userID: userID,
            id: socket.id,
        })

        socket.userID = userID;

        if (!socket.rooms.has("Unity") && useEncoders) {
            var encodedSpawn = encodeSpawnMessage(socket.userID + ", " + base + ", " + wings + ", " + thrust + ", " + bc + ", " + wc + ", " + tc)
            io.to("Unity").emit('spawn', encodedSpawn);
        }
        else if(!socket.rooms.has("Unity"))
        {
            io.to("Unity").emit('spawn', socket.userID, base, wings, thrust, bc, wc, tc);
        }
    });

    socket.on('rejoin', (data) => {
        console.log('rejoin attempt: ' + data + " " + data.userID + " " + data.id);
        const userID = data.userID;
        clearTimeout(deleteTimers.get(userID));
        deleteTimers.delete(userID);
        const existingSocketID = activeUsers.get(userID);

        if (existingSocketID && existingSocketID !== socket.id) {
            const oldSocket = io.sockets.sockets.get(existingSocketID);
            if (oldSocket) {
                try {
                    for (const room of oldSocket.rooms) {
                        oldSocket.leave(room);
                    }
                    oldSocket.userID = null;
                    console.log('Old socket rooms cleared:', existingSocketID);
                } catch (err) {
                    console.error('Error clearing old socket rooms:', err.message);
                }
            }

            activeUsers.set(userID, socket.id);
            socket.userID = userID;

            socket.emit('confirmed', {
                success: true,
                userID: userID,
            })
            console.log('Session restored:', userID);
        }
        else {
            socket.emit('error', { message: 'Invalid session, joining fresh' });
        }
    })

    socket.on('ping', (payload) => {
        socket.emit('pong', payload);   // echo back for latency measurement
    });


    socket.on('input', (data) => {
        inputCount++;
        if(useEncoders){
            var encodedInput = encodeInputMessage(socket.userID + ", " + data);
            io.to("Unity").volatile.emit('input', encodedInput);
        }
        else{
            io.to("Unity").volatile.emit('input', data, socket.userID, socket.id);
        }
    });

const deleteTimers = new Map();
const DELETE_DELAY_MS = 1000;

socket.on('disconnecting', (reason) => {
    console.log('disconnecting:', socket.userID, socket.id, 'reason:', reason);
    if (socket.userID && activeUsers.get(socket.userID) === socket.id) {
        const deadSocketID = socket.id;
        deleteTimers.set(socket.userID, setTimeout(() => {
            deleteTimers.delete(socket.userID);
            if (activeUsers.get(socket.userID) !== deadSocketID) {
                console.log('delete aborted — user rebound:', socket.userID);
                return;
            }
            activeUsers.delete(socket.userID);
            io.to("Unity").emit('delete', socket.userID, deadSocketID);
        }, DELETE_DELAY_MS));
    }
});

    socket.on('disconnect', (reason) => {
        console.log('disconnected:', socket.userID, socket.id, 'reason:', reason);
    });

    socket.on('error', (err) => {
        console.error('Socket error:', err);
    });
});

function generateUserID() {
    return `user_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`
}

const TYPES = { user: 1 }; 

function encodeInputMessage(str) {
  // Parse: "user_1765700000000_abc1234, 1"
  const m = str.match(/^(\w+)_(\d+)_([0-9a-z]+), (\d+)$/i);
  if (!m) throw new Error(`Unrecognized format: ${str}`);

  const [, prefix, tsStr, randStr, inputStr] = m;
  const ts = Number(tsStr);
  const rand = parseInt(randStr, 36);
  const input = Number(inputStr);

  const dv = new DataView(new ArrayBuffer(13));
  dv.setUint8(0, TYPES[prefix]); // byte 1 is "user"
  dv.setUint16(1, Math.floor(ts / 2 ** 32), false); // byte 2 and 3 are time divide by 2 ^ 32 as it can then fit into 2 bytes as a whole number
  dv.setUint32(3, ts >>> 0, false); //byte 4 till 7 is what ever could not be divide anymore
  dv.setUint8(7, Math.floor(rand / 2 ** 32) & 0xff); //Same as above but for the random characters
  dv.setUint32(8, rand >>> 0, false);
  dv.setUint8(12, input); //the input that we want to sent
  return new Uint8Array(dv.buffer);
}

function encodeSpawnMessage(str) {
  // Parse: "user_1765700000000_abc1234, 1, 1, 1, 1, 1, 1"
  const m = str.match(/^(\w+)_(\d+)_([0-9a-z]+), (\d+), (\d+), (\d+), (\d+), (\d+), (\d+)$/i);
  if (!m) throw new Error(`Unrecognized format: ${str}`);

  const [, typeName, tsStr, randStr, bpStr, wpStr, tpStr, bcStr, wcStr, tcStr] = m;
  const ts = Number(tsStr);
  const rand = parseInt(randStr, 36);
  const bp = Number(bpStr);
  const wp = Number(wpStr);
  const tp = Number(tpStr);
  const bc = Number(bcStr);
  const wc = Number(wcStr);
  const tc = Number(tcStr);

  //See above
  const dv = new DataView(new ArrayBuffer(18));
  dv.setUint8(0, TYPES[typeName]);
  dv.setUint16(1, Math.floor(ts / 2 ** 32), false);
  dv.setUint32(3, ts >>> 0, false);
  dv.setUint8(7, Math.floor(rand / 2 ** 32) & 0xff);
  dv.setUint32(8, rand >>> 0, false);
  dv.setUint8(12, bp);
  dv.setUint8(13, wp);
  dv.setUint8(14, tp);
  dv.setUint8(15, bc);
  dv.setUint8(16, wc);
  dv.setUint8(17, tc);
  return new Uint8Array(dv.buffer);
}

httpServer.listen(port, '0.0.0.0', () => {
    console.log(`Server running at http://localhost:${port}/`);
});