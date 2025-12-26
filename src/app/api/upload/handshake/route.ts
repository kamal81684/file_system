import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { randomUUID } from 'crypto'

const CHUNK_SIZE = 5 * 1024 * 1024 // 5MB

export async function POST(request: NextRequest) {
  try {
    const body = await request.json()
    const { filename, fileSize, fileHash } = body

    if (!filename || !fileSize || !fileHash) {
      return NextResponse.json(
        { error: 'Missing required fields' },
        { status: 400 }
      )
    }

    // Check if an upload with the same file hash already exists
    let existingUpload = await db.upload.findFirst({
      where: {
        fileHash
      },
      include: {
        chunks: true
      }
    })

    let uploadId: string
    let existingChunks: any[] = []

    if (existingUpload) {
      // Upload exists, check status
      if (existingUpload.status === 'COMPLETED') {
        return NextResponse.json({
          error: 'File already uploaded',
          uploadId: existingUpload.id,
          status: 'COMPLETED'
        }, { status: 409 })
      }

      // Resume existing upload
      uploadId = existingUpload.id
      existingChunks = existingUpload.chunks.filter(c => c.status === 'SUCCESS')

      // Update status to UPLOADING if it was PROCESSING or FAILED
      if (existingUpload.status === 'PROCESSING' || existingUpload.status === 'FAILED') {
        await db.upload.update({
          where: { id: uploadId },
          data: { status: 'UPLOADING' }
        })
      }
    } else {
      // Create new upload
      const totalChunks = Math.ceil(fileSize / CHUNK_SIZE)

      uploadId = randomUUID()

      await db.upload.create({
        data: {
          id: uploadId,
          filename,
          fileSize,
          fileHash,
          totalChunks,
          uploadedChunks: 0,
          status: 'UPLOADING'
        }
      })

      // Initialize chunks
      const chunksData = []
      for (let i = 0; i < totalChunks; i++) {
        chunksData.push({
          id: randomUUID(),
          uploadId,
          chunkIndex: i,
          status: 'PENDING',
          fileSize: Math.min(CHUNK_SIZE, fileSize - i * CHUNK_SIZE)
        })
      }

      await db.chunk.createMany({
        data: chunksData
      })
    }

    return NextResponse.json({
      uploadId,
      existingChunks,
      totalChunks: existingUpload?.totalChunks || Math.ceil(fileSize / CHUNK_SIZE),
      status: existingUpload?.status || 'UPLOADING'
    })
  } catch (error) {
    console.error('Handshake error:', error)
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    )
  }
}
