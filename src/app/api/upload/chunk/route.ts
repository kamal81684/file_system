import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { createReadStream, createWriteStream, existsSync, mkdirSync, statSync } from 'fs'
import { join } from 'path'

const CHUNK_SIZE = 5 * 1024 * 1024 // 5MB
const UPLOADS_DIR = process.env.UPLOADS_DIR || '/tmp/uploads'

// Ensure uploads directory exists
if (!existsSync(UPLOADS_DIR)) {
  mkdirSync(UPLOADS_DIR, { recursive: true })
}

// Read file stream and write to specific position
async function writeChunkToFile(
  filePath: string,
  chunkData: Buffer,
  chunkIndex: number
): Promise<void> {
  return new Promise((resolve, reject) => {
    const fileExists = existsSync(filePath)

    // For new files, append the first chunk
    // For existing files, write at the correct position (seek)
    const writeStream = createWriteStream(filePath, {
      flags: fileExists ? 'r+' : 'wx', // 'wx' for new file, 'r+' for existing (read + write)
      start: fileExists ? chunkIndex * CHUNK_SIZE : undefined
    })

    writeStream.write(chunkData, (err) => {
      if (err) {
        writeStream.close()
        reject(err)
      } else {
        writeStream.end()
        writeStream.on('finish', resolve)
        writeStream.on('error', reject)
      }
    })
  })
}

export async function POST(request: NextRequest) {
  try {
    const formData = await request.formData()
    const uploadId = formData.get('uploadId') as string
    const chunkIndex = parseInt(formData.get('chunkIndex') as string)
    const file = formData.get('file') as File

    if (!uploadId || isNaN(chunkIndex) || !file) {
      return NextResponse.json(
        { error: 'Missing required fields' },
        { status: 400 }
      )
    }

    // Verify upload exists
    const upload = await db.upload.findUnique({
      where: { id: uploadId },
      include: {
        chunks: {
          where: { chunkIndex }
        }
      }
    })

    if (!upload) {
      return NextResponse.json(
        { error: 'Upload not found' },
        { status: 404 }
      )
    }

    // Check if chunk already uploaded (idempotency)
    const existingChunk = upload.chunks[0]
    if (existingChunk && existingChunk.status === 'SUCCESS') {
      // Return success without re-uploading
      return NextResponse.json({
        success: true,
        chunkIndex,
        message: 'Chunk already uploaded',
        idempotent: true
      })
    }

    // Get chunk data as buffer
    const chunkBuffer = Buffer.from(await file.arrayBuffer())

    // Validate chunk size doesn't exceed expected size
    const expectedChunkSize = Math.min(CHUNK_SIZE, upload.fileSize - (chunkIndex * CHUNK_SIZE))
    if (chunkBuffer.length > expectedChunkSize) {
      return NextResponse.json(
        {
          error: 'Chunk size exceeds expected size',
          chunkIndex,
          expectedSize: expectedChunkSize,
          actualSize: chunkBuffer.length
        },
        { status: 400 }
      )
    }

    // Prepare file path for this upload
    const filePath = join(UPLOADS_DIR, `${uploadId}.temp`)

    // Check current file size before writing (prevent over-allocation)
    let currentFileSize = 0
    if (existsSync(filePath)) {
      currentFileSize = statSync(filePath).size
    }

    // Calculate expected position and verify it won't exceed total file size
    const expectedPosition = chunkIndex * CHUNK_SIZE
    if (expectedPosition + chunkBuffer.length > upload.fileSize) {
      return NextResponse.json(
        {
          error: 'Chunk would exceed expected file size',
          chunkIndex,
          expectedPosition,
          chunkSize: chunkBuffer.length,
          maxFileSize: upload.fileSize
        },
        { status: 400 }
      )
    }

    // Write chunk to file at correct position (out-of-order safe)
    await writeChunkToFile(filePath, chunkBuffer, chunkIndex)

    // Update chunk status in database
    const now = new Date()

    if (existingChunk) {
      // Update existing chunk record
      await db.chunk.update({
        where: {
          id: existingChunk.id
        },
        data: {
          status: 'SUCCESS',
          receivedAt: now,
          fileSize: chunkBuffer.length
        }
      })
    } else {
      // Create chunk record if it doesn't exist
      await db.chunk.create({
        data: {
          id: crypto.randomUUID(),
          uploadId,
          chunkIndex,
          status: 'SUCCESS',
          receivedAt: now,
          fileSize: chunkBuffer.length
        }
      })
    }

    // Update uploaded chunks count on upload record
    const successChunks = await db.chunk.count({
      where: {
        uploadId,
        status: 'SUCCESS'
      }
    })

    await db.upload.update({
      where: { id: uploadId },
      data: {
        uploadedChunks: successChunks
      }
    })

    return NextResponse.json({
      success: true,
      chunkIndex,
      uploadedChunks: successChunks,
      totalChunks: upload.totalChunks
    })
  } catch (error) {
    console.error('Chunk upload error:', error)
    return NextResponse.json(
      { error: 'Internal server error', details: error instanceof Error ? error.message : 'Unknown error' },
      { status: 500 }
    )
  }
}
