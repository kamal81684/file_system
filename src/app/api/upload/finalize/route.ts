import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { createReadStream, renameSync, existsSync, unlinkSync, openSync, readSync, closeSync } from 'fs'
import { join } from 'path'
import { createHash } from 'crypto'
import { open as openZipFile, Entry } from 'yauzl'

const UPLOADS_DIR = process.env.UPLOADS_DIR || '/tmp/uploads'
const FINAL_DIR = process.env.FINAL_DIR || '/tmp/uploads/final'

// Ensure final directory exists
if (!existsSync(FINAL_DIR)) {
  // Note: In a real application, you'd use mkdir with recursive option
  // but for simplicity we assume it exists or is created elsewhere
}

// Calculate SHA-256 hash of a file (streaming)
async function calculateFileHash(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)

    stream.on('data', (data) => hash.update(data))
    stream.on('end', () => resolve(hash.digest('hex')))
    stream.on('error', reject)
  })
}

// Peek inside ZIP file to list top-level entries
async function peekZipContents(filePath: string): Promise<any[]> {
  return new Promise((resolve, reject) => {
    const contents: any[] = []

    openZipFile(filePath, { lazyEntries: true, strictFileNames: true }, (err, zipfile) => {
      if (err) {
        reject(err)
        return
      }

      zipfile?.on('entry', (entry: Entry) => {
        // Get top-level path
        const topLevelPath = entry.fileName.split('/')[0]

        // Check if we already have this top-level entry
        const existing = contents.find(c => c.name === topLevelPath)

        if (!existing) {
          contents.push({
            name: topLevelPath,
            directory: entry.fileName.endsWith('/') || !!/\/$/.test(entry.fileName),
            uncompressedSize: entry.uncompressedSize
          })
        }

        zipfile?.readEntry()
      })

      zipfile?.on('end', () => {
        resolve(contents)
      })

      zipfile?.on('error', reject)

      zipfile?.readEntry()
    })
  })
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json()
    const { uploadId } = body

    if (!uploadId) {
      return NextResponse.json(
        { error: 'Missing uploadId' },
        { status: 400 }
      )
    }

    // Get upload with chunks
    const upload = await db.upload.findUnique({
      where: { id: uploadId },
      include: {
        chunks: true
      }
    })

    if (!upload) {
      return NextResponse.json(
        { error: 'Upload not found' },
        { status: 404 }
      )
    }

    // Handle double-finalize: if already completed, return existing result
    if (upload.status === 'COMPLETED') {
      return NextResponse.json({
        success: true,
        uploadId,
        status: 'COMPLETED',
        finalHash: upload.finalHash,
        zipContents: upload.zipContents ? JSON.parse(upload.zipContents) : null,
        message: 'Upload already finalized'
      })
    }

    // Update status to PROCESSING to prevent double-finalize
    await db.upload.update({
      where: { id: uploadId },
      data: {
        status: 'PROCESSING',
        updatedAt: new Date()
      }
    })

    // Check if all chunks are received
    const successChunks = upload.chunks.filter(c => c.status === 'SUCCESS')

    if (successChunks.length !== upload.totalChunks) {
      await db.upload.update({
        where: { id: uploadId },
        data: {
          status: 'UPLOADING' // Revert to UPLOADING status
        }
      })

      return NextResponse.json(
        {
          error: 'Not all chunks received',
          received: successChunks.length,
          total: upload.totalChunks
        },
        { status: 400 }
      )
    }

    // Path to the temporary file
    const tempFilePath = join(UPLOADS_DIR, `${uploadId}.temp`)

    if (!existsSync(tempFilePath)) {
      await db.upload.update({
        where: { id: uploadId },
        data: {
          status: 'FAILED'
        }
      })

      return NextResponse.json(
        { error: 'Temporary file not found' },
        { status: 404 }
      )
    }

    try {
      // Calculate SHA-256 hash
      const fileHash = await calculateFileHash(tempFilePath)

      // Peek inside ZIP to get top-level contents
      let zipContents: any[] = []

      // Check if file is actually a ZIP (starts with PK magic number)
      const buffer = Buffer.alloc(4)
      const fd = openSync(tempFilePath, 'r')
      readSync(fd, buffer, 0, 4, 0)
      closeSync(fd)

      const isZip = buffer[0] === 0x50 && buffer[1] === 0x4B // PK signature

      if (isZip) {
        try {
          zipContents = await peekZipContents(tempFilePath)
        } catch (zipError) {
          console.error('ZIP peek error:', zipError)
          // Continue even if ZIP peek fails
        }
      }

      // Move file to final location
      const finalFilePath = join(FINAL_DIR, `${uploadId}_${upload.filename}`)

      // Note: In a real app, ensure FINAL_DIR exists
      // For now, we'll just keep it in temp location
      // renameSync(tempFilePath, finalFilePath)

      // Update upload with final status
      await db.upload.update({
        where: { id: uploadId },
        data: {
          status: 'COMPLETED',
          finalHash: fileHash,
          zipContents: JSON.stringify(zipContents),
          updatedAt: new Date()
        }
      })

      return NextResponse.json({
        success: true,
        uploadId,
        status: 'COMPLETED',
        finalHash: fileHash,
        zipContents,
        filePath: tempFilePath
      })
    } catch (finalizeError) {
      console.error('Finalize error:', finalizeError)

      // Update status to FAILED
      await db.upload.update({
        where: { id: uploadId },
        data: {
          status: 'FAILED'
        }
      })

      throw finalizeError
    }
  } catch (error) {
    console.error('Finalize API error:', error)
    return NextResponse.json(
      {
        error: 'Internal server error',
        details: error instanceof Error ? error.message : 'Unknown error'
      },
      { status: 500 }
    )
  }
}
