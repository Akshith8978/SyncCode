import express from 'express'
import { createServer } from 'http'
import { Server } from 'socket.io'
import cors from 'cors'
import OTEngine from './ot-engine.js'
import RedisManager from './redis-manager.js'
import ExecutionEngine from './execution-engine.js'

const app = express()
const httpServer = createServer(app)
const io = new Server(httpServer, {
    cors: {
        origin: '*',
        methods: ['GET', 'POST']
    }
})

const PORT = process.env.PORT || 3001

// Middleware
app.use(cors())
app.use(express.json())

// Initialize services
const otEngine = new OTEngine()
const redisManager = new RedisManager()
const executionEngine = new ExecutionEngine()

// In-memory storage (fallback if Redis not available)
const rooms = new Map()

const INSTANCE_ID = process.env.INSTANCE_ID || `srv-${process.pid}-${Math.random().toString(36).slice(2, 8)}`

function buildOperations(oldText, newText) {
    if (oldText === newText) return []
    let start = 0
    while (start < oldText.length && start < newText.length && oldText[start] === newText[start]) {
        start++
    }
    let oldEnd = oldText.length
    let newEnd = newText.length
    while (oldEnd > start && newEnd > start && oldText[oldEnd - 1] === newText[newEnd - 1]) {
        oldEnd--
        newEnd--
    }
    const ops = []
    if (oldEnd > start) {
        ops.push({ type: 'delete', position: start, length: oldEnd - start })
    }
    if (newEnd > start) {
        const content = newText.slice(start, newEnd)
            ops.push({ type: 'insert', position: start, content, length: content.length })
    }
    return ops
}

// Helper to get or create room
function getRoom(roomId) {
    if (!rooms.has(roomId)) {
        rooms.set(roomId, {
            document: '# Write your Python code here\nprint("Hello, SyncCode!")\n',
            version: 0,
            users: [],
            operations: []
        })
    }
    return rooms.get(roomId)
}

// Socket.io connection handler
io.on('connection', (socket) => {
    console.log(`Client connected: ${socket.id}`)

    // Join room
    socket.on('join-room', async ({ roomId, user }) => {
        socket.join(roomId)
        console.log(`User ${user.name} joined room ${roomId}`)

        const room = getRoom(roomId)

        const savedState = await redisManager.getDocument(roomId)
        if (savedState && room.version === 0) {
            room.document = savedState.document ?? room.document
            room.version = savedState.version ?? room.version
            room.operations = await redisManager.getOperations(roomId)
        }

        await redisManager.subscribe(`room:${roomId}`, (event) => {
            if (event.instanceId === INSTANCE_ID) return
            room.document = event.code
            room.version = event.version
            if (event.operation) room.operations.push(event.operation)
            io.to(roomId).emit('code-change', {
                code: event.code,
                operation: event.operation,
                version: event.version,
                userId: event.userId
            })
        })

        // Add user to room
        room.users.push({
            ...user,
            socketId: socket.id
        })

        // Send current state to new user
        socket.emit('room-state', {
            document: room.document,
            version: room.version,
            users: room.users
        })

        // Notify others
        socket.to(roomId).emit('users-update', room.users)
    })

    // Handle code changes via OT engine and Redis Pub/Sub
    socket.on('code-change', async ({ roomId, code, operation, baseVersion, userId }) => {
        const room = getRoom(roomId)
        const normalizedOp = operation
            ? {
                ...operation,
                length: operation.type === 'insert'
                     ? (operation.length ?? (operation.content ? operation.content.length : 0))
                    : (operation.length ?? 0)
            }
            : null
        const incomingOps = normalizedOp ? [normalizedOp] : buildOperations(room.document, code ?? '')        
        const concurrentOps = (typeof baseVersion === 'number' && baseVersion < room.version)
            ? room.operations.slice(baseVersion)
            : []

        let lastOp = null
        for (const op of incomingOps) {
            const transformed = concurrentOps.length > 0
                ? otEngine.transformAgainstOperations(op, concurrentOps)
                : op

            if (otEngine.validate(transformed, room.document.length)) {
                room.document = otEngine.apply(room.document, transformed)
                room.operations.push(transformed)
                room.version++
                lastOp = transformed
                await redisManager.addOperation(roomId, transformed)
            }
        }

        if (incomingOps.length === 0) {
            room.version++
        }

        await redisManager.setDocument(roomId, { document: room.document, version: room.version })
        await redisManager.publish(`room:${roomId}`, {
            instanceId: INSTANCE_ID,
            code: room.document,
            operation: lastOp,
            version: room.version,
            userId
        })

        // Broadcast to all other clients in the room
        socket.to(roomId).emit('code-change', {
            code: room.document,
            operation: lastOp,
            version: room.version,
            userId
        })

        console.log(`Code updated in room ${roomId}, version ${room.version}`)
    })

    // Handle code execution
    socket.on('execute-code', async ({ language, code }) => {
        console.log(`Executing ${language} code...`)

        try {
            const startTime = Date.now()
            const result = await executionEngine.execute(language, code)
            const executionTime = Date.now() - startTime

            console.log(`Execution completed in ${executionTime}ms`)

            socket.emit('execution-result', {
                ...result,
                executionTime
            })
        } catch (error) {
            console.error('Execution error:', error)
            socket.emit('execution-error', {
                message: error.message
            })
        }
    })

    // Handle disconnection
    socket.on('disconnect', () => {
        console.log(`Client disconnected: ${socket.id}`)

        // Remove user from all rooms
        rooms.forEach((room, roomId) => {
            const initialLength = room.users.length
            room.users = room.users.filter(u => u.socketId !== socket.id)

            if (room.users.length < initialLength) {
                io.to(roomId).emit('users-update', room.users)
            }
        })
    })
})

// Health check endpoint
app.get('/health', (req, res) => {
    res.json({
        status: 'ok',
        timestamp: new Date().toISOString(),
        activeRooms: rooms.size
    })
})

// Start server
httpServer.listen(PORT, () => {
    console.log(`
  ⚡ SyncCode Server Running
  ─────────────────────────
  Port:    ${PORT}
  Health:  http://localhost:${PORT}/health
  Status:  Ready for connections
  ─────────────────────────
  `)
})
