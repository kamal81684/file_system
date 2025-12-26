# Large File Upload System

A production-ready system for uploading large files (>1GB) with chunking, resumability, and fault tolerance. Built with Next.js 15, TypeScript, Prisma, and SQLite.

## 📋 Table of Contents

- [Overview](#overview)
- [Architecture](#architecture)
- [Technical Implementation](#technical-implementation)
- [Features](#features)
- [API Endpoints](#api-endpoints)
- [Bonus Cases Handled](#bonus-cases-handled)
- [Trade-offs](#trade-offs)
- [Future Enhancements](#future-enhancements)

## 🎯 Overview

This system demonstrates advanced file handling techniques including:
- **Chunked Upload**: Files are split into 5MB chunks and uploaded in parallel
- **Resumability**: Uploads can be paused and resumed, or recover from page refreshes
- **Fault Tolerance**: Retry with exponential backoff, idempotent operations
- **Memory Efficiency**: Streaming I/O prevents loading entire files into memory
- **Data Integrity**: SHA-256 hash verification ensures file integrity
- **ZIP Peeking**: Inspects ZIP contents without full extraction

## 🏗️ Architecture

### Technology Stack

**Frontend:**
- Next.js 15 with App Router
- React with TypeScript
- Tailwind CSS with shadcn/ui components
- Lucide icons

**Backend:**
- Next.js API Routes (server-side)
- Node.js runtime (built-in to Next.js)
- Prisma ORM with SQLite

**Database:**
- SQLite (production-ready relational database)
- Prisma ORM for type-safe database access

### System Flow

```
┌─────────────┐
│   Frontend  │
│  (Next.js)  │
└──────┬──────┘
       │
       │ 1. Handshake (check existing upload)
       ↓
┌─────────────┐
│   Backend   │
│ (API Routes)│
└──────┬──────┘
       │
       ├─► 2. Chunk Upload (streaming to disk)
       │
       ├─► 3. Database Update (chunk status)
       │
       └─► 4. Finalize (hash calculation + ZIP peek)
               ↓
         ┌─────────────┐
         │  Database   │
         │  (Prisma)   │
         └─────────────┘
```

## 🔧 Technical Implementation

### 1. File Integrity (Hashing)

**Implementation:**
- Client-side: Simple hash generated from filename + size + modification time
- Server-side: SHA-256 hash calculated on the assembled file using Node.js `crypto` module with streaming

**Code Example:**
```typescript
async function calculateFileHash(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)

    stream.on('data', (data) => hash.update(data))
    stream.on('end', () => resolve(hash.digest('hex')))
    stream.on('error', reject)
  })
}
```

**Why SHA-256?**
- Cryptographically secure
- Widely supported
- Low collision probability
- Computationally efficient

### 2. Pause/Resume Logic

**Handshake Mechanism:**
1. Before starting upload, frontend calls `/api/upload/handshake`
2. Backend checks if file with same hash already exists
3. If exists and incomplete, returns list of successfully uploaded chunks
4. Frontend resumes from missing chunks

**Implementation Details:**
- Database tracks each chunk's status (PENDING, UPLOADING, SUCCESS, ERROR)
- Frontend skips chunks marked as SUCCESS
- Resumable across page refreshes and browser restarts

### 3. Streaming I/O

**Memory-Efficient Approach:**
```typescript
// Using Node.js fs streams to write chunks directly to disk
const writeStream = createWriteStream(filePath, {
  flags: 'r+', // Read and write
  start: chunkIndex * CHUNK_SIZE // Write at specific position
})

writeStream.write(chunkBuffer)
```

**Benefits:**
- No need to hold entire file in memory
- Supports out-of-order chunk delivery
- Random access writes enable idempotency

## ✨ Features

### Frontend Features

1. **Smart File Upload**
   - Automatic chunking (5MB chunks)
   - Concurrent upload limit (3 simultaneous)
   - Progress visualization (0-100%)

2. **Visual Feedback**
   - Global progress bar
   - Chunk status grid (10x10 visualization)
   - Live metrics: MB/s, ETA, uploaded size
   - Status icons: Pending, Uploading, Success, Error

3. **User Experience**
   - Pause/Resume functionality
   - Automatic retry with exponential backoff
   - Resumable after page refresh
   - Error handling with user-friendly messages

### Backend Features

1. **Resilient Upload**
   - Streaming I/O (memory-efficient)
   - Idempotent chunk operations
   - Out-of-order chunk support
   - Concurrent request handling

2. **Data Integrity**
   - SHA-256 hash calculation
   - Chunk verification
   - File size validation

3. **ZIP Inspection**
   - Streaming ZIP parsing
   - Lists top-level contents only
   - No full extraction required

## 📡 API Endpoints

### POST `/api/upload/handshake`

Initializes upload and checks for existing partial uploads.

**Request:**
```json
{
  "filename": "large-file.zip",
  "fileSize": 1073741824,
  "fileHash": "base64-encoded-hash"
}
```

**Response:**
```json
{
  "uploadId": "uuid",
  "existingChunks": [...],
  "totalChunks": 205,
  "status": "UPLOADING"
}
```

### POST `/api/upload/chunk`

Uploads a single chunk with streaming I/O.

**Request:** `multipart/form-data`
- `uploadId`: string
- `chunkIndex`: number
- `file`: Blob (5MB chunk)

**Response:**
```json
{
  "success": true,
  "chunkIndex": 0,
  "uploadedChunks": 1,
  "totalChunks": 205
}
```

### POST `/api/upload/finalize`

Finalizes upload, calculates hash, and inspects ZIP.

**Request:**
```json
{
  "uploadId": "uuid"
}
```

**Response:**
```json
{
  "success": true,
  "uploadId": "uuid",
  "status": "COMPLETED",
  "finalHash": "sha256-hash",
  "zipContents": [...],
  "filePath": "/tmp/uploads/uuid.temp"
}
```

### GET `/api/upload/recovery?uploadId=uuid`

Checks recovery status after server crash.

**Response:**
```json
{
  "success": true,
  "recoveryInfo": {
    "uploadId": "uuid",
    "status": "UPLOADING",
    "fileStatus": {
      "exists": true,
      "fileSizeOnDisk": 524288000,
      "chunksVerified": 102
    },
    "recoveryAction": "RESUME",
    "missingChunks": [102, 103, ...]
  }
}
```

### POST `/api/upload/recovery`

Recovers an upload after server crash.

**Request:**
```json
{
  "uploadId": "uuid"
}
```

### GET/POST `/api/upload/cleanup`

Lists or removes orphaned uploads (>24 hours old or failed).

## 🎁 Bonus Cases Handled

### 1. Double-Finalize

**Problem:** Multiple finalize requests arrive simultaneously.

**Solution:**
- Set status to PROCESSING before finalizing
- Return early if already COMPLETED
- Atomic status updates in database

```typescript
// Prevent double-finalize
if (upload.status === 'COMPLETED') {
  return { success: true, status: 'COMPLETED', finalHash: upload.finalHash }
}

// Update to PROCESSING atomically
await db.upload.update({
  where: { id: uploadId },
  data: { status: 'PROCESSING' }
})
```

### 2. Network Flapping

**Problem:** 30% failure rate during upload.

**Solution:**
- Exponential backoff retry (1s, 2s, 4s)
- Maximum 3 retries per chunk
- Failed chunks marked as ERROR for visibility
- Automatic retry queue

```typescript
const backoffDelay = Math.pow(2, retryCount) * 1000 // 1s, 2s, 4s
await new Promise(resolve => setTimeout(resolve, backoffDelay))
```

### 3. Out-of-Order Delivery

**Problem:** Chunk 10 arrives before Chunk 2.

**Solution:**
- Random access writes using `start` offset
- Each chunk written to correct position
- Order-independent assembly
- Finalize only when all chunks received

```typescript
const writeStream = createWriteStream(filePath, {
  flags: 'r+',
  start: chunkIndex * CHUNK_SIZE // Write at correct position
})
```

### 4. Server Crash Recovery

**Problem:** Backend restarts mid-upload.

**Solution:**
- Recovery API checks disk and database state
- Chunks persisted on disk survive crash
- Database tracks chunk statuses
- Resume from incomplete state

**Recovery Actions:**
- `FILE_MISSING`: Restart upload from scratch
- `FILE_INCOMPLETE`: Resume from missing chunks
- `FILE_COMPLETE`: Trigger finalization

## ⚖️ Trade-offs

### 1. Database Choice: SQLite vs MySQL

**Choice:** SQLite with Prisma

**Reasons:**
- Zero configuration required
- Fast for read-heavy operations
- Sufficient for single-instance deployment
- Embedded, no external service dependencies

**Trade-offs:**
- Limited to single write operation at a time
- Not suitable for distributed systems
- File-based storage requires proper file permissions

**Mitigation:**
- Prisma handles connection pooling
- SQLite handles concurrent reads well
- Can migrate to PostgreSQL/MySQL for scaling

### 2. File Storage: Local Disk vs Cloud Storage

**Choice:** Local filesystem (`/tmp/uploads`)

**Reasons:**
- Fastest I/O performance
- No external dependencies
- Simple implementation
- Easy cleanup

**Trade-offs:**
- Limited to single server disk space
- No built-in redundancy
- Requires manual cleanup for long-term storage
- Not distributed across multiple instances

**Mitigation:**
- Cleanup mechanism removes orphaned uploads
- Can migrate to S3/Google Cloud Storage
- Move completed files to persistent storage

### 3. Chunk Size: 5MB

**Reasons:**
- Good balance between memory and network overhead
- Reasonable retry size
- Compatible with most server timeouts
- Progress granularity is acceptable

**Trade-offs:**
- More API calls for large files
- Higher database write operations
- Could be optimized based on network conditions

**Alternative:** Dynamic chunk size based on network speed

### 4. Hash Algorithm: SHA-256

**Reasons:**
- Cryptographically secure
- Widely supported
- Good collision resistance

**Trade-offs:**
- Slower than MD5 or SHA-1
- For large files, can add significant finalization time

**Mitigation:**
- Streaming hash calculation (not loading entire file)
- Performed only during finalization

### 5. Retry Strategy: Exponential Backoff

**Reasons:**
- Reduces server load during outages
- Increases chance of success with retries
- Industry-standard approach

**Trade-offs:**
- Slower total upload time during failures
- Fixed max retries (3) may not always be sufficient

**Alternative:** Adaptive retry based on error type

### 6. ZIP Inspection: yauzl (Streaming)

**Reasons:**
- Streaming approach (memory-efficient)
- Lists entries without full extraction
- Fast for large archives

**Trade-offs:**
- Limited to reading ZIP headers
- Cannot verify file contents
- Adds dependency (yauzl)

**Mitigation:** Hash verification ensures overall integrity

## 🚀 Future Enhancements

### 1. Performance Optimizations

- **Dynamic Chunk Sizing**: Adjust chunk size based on network speed
- **Parallel Finalization**: Calculate hash and inspect ZIP simultaneously
- **Compression**: Compress chunks during transfer
- **CDN Integration**: Distribute upload endpoints

### 2. Security Enhancements

- **Authentication**: User authentication for uploads
- **Authorization**: File type and size restrictions
- **Virus Scanning**: Scan files during/after upload
- **Encryption**: Encrypt chunks at rest and in transit

### 3. Scalability Improvements

- **Database Migration**: PostgreSQL/MySQL for multi-instance deployments
- **Object Storage**: S3/Google Cloud Storage integration
- **Load Balancing**: Distribute uploads across multiple servers
- **Microservices**: Separate upload service from main app

### 4. User Experience

- **Drag & Drop**: Native file drag and drop support
- **Folder Upload**: Upload entire folder structures
- **Preview**: Generate file previews (images, videos)
- **Download Manager**: Download completed files with resume support

### 5. Monitoring & Analytics

- **Real-time Metrics**: Upload statistics dashboard
- **Error Tracking**: Detailed error logging
- **Performance Metrics**: Average upload speeds, success rates
- **User Analytics**: Upload patterns and usage statistics

### 6. Advanced Features

- **Multi-part Upload**: S3-style multi-part upload
- **Chunk Deduplication**: Store unique chunks only (deduplication)
- **Differential Upload**: Upload only changed parts for file updates
- **WebRTC**: P2P file transfer for local networks

### 7. Testing

- **Load Testing**: Simulate 1000+ concurrent uploads
- **Failure Injection**: Test with random failures
- **Network Simulation**: Test with slow/unreliable connections
- **Cross-browser Testing**: Ensure compatibility across browsers

## 📝 Usage

### Starting the Application

```bash
# Install dependencies
bun install

# Push database schema
bun run db:push

# Start development server (auto-started)
bun run dev
```

### Testing the System

1. Open http://localhost:3000
2. Click "Select File"
3. Choose a large file (or any file for testing)
4. Click "Start Upload"
5. Watch the progress visualization
6. Optionally pause/resume the upload
7. View ZIP contents after completion

### Testing Bonus Cases

**Network Flapping:**
- Simulate 30% failure rate in developer tools
- Observe automatic retry with exponential backoff

**Server Crash:**
- Start an upload
- Restart the development server
- Refresh page - should resume automatically

**Out-of-Order Delivery:**
- Modify frontend to send chunks in random order
- Verify correct file assembly

## 🤝 Contributing

This is a demonstration project. For production use, consider the trade-offs and implement the suggested enhancements.

## 📄 License

This project is part of a WebDev Assignment demonstrating advanced file upload capabilities.
# file_system
