import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { existsSync, statSync } from 'fs'
import { join } from 'path'

const UPLOADS_DIR = process.env.UPLOADS_DIR || '/tmp/uploads'

// Get recovery status for an upload
export async function GET(request: NextRequest) {
  try {
    const searchParams = request.nextUrl.searchParams
    const uploadId = searchParams.get('uploadId')

    if (!uploadId) {
      return NextResponse.json(
        { error: 'Missing uploadId parameter' },
        { status: 400 }
      )
    }

    const upload = await db.upload.findUnique({
      where: { id: uploadId },
      include: {
        chunks: {
          orderBy: { chunkIndex: 'asc' }
        }
      }
    })

    if (!upload) {
      return NextResponse.json(
        { error: 'Upload not found' },
        { status: 404 }
      )
    }

    const recoveryInfo = {
      uploadId: upload.id,
      filename: upload.filename,
      status: upload.status,
      fileSize: upload.fileSize,
      totalChunks: upload.totalChunks,
      uploadedChunks: upload.uploadedChunks,
      createdAt: upload.createdAt,
      updatedAt: upload.updatedAt
    }

    // Check if temporary file exists and verify its size
    const tempFilePath = join(UPLOADS_DIR, `${uploadId}.temp`)
    let fileExists = false
    let fileSizeOnDisk = 0
    let chunksVerified = 0

    if (existsSync(tempFilePath)) {
      fileExists = true
      const stats = statSync(tempFilePath)
      fileSizeOnDisk = stats.size

      // Count how many chunks we have data for
      const successChunks = upload.chunks.filter(c => c.status === 'SUCCESS').length
      chunksVerified = successChunks
    }

    recoveryInfo['fileStatus'] = {
      exists: fileExists,
      fileSizeOnDisk,
      chunksVerified,
      isComplete: fileExists && fileSizeOnDisk >= upload.fileSize
    }

    // Calculate recovery action needed
    let recoveryAction = 'NONE'
    let missingChunks: number[] = []

    if (upload.status === 'UPLOADING' || upload.status === 'PROCESSING') {
      if (!fileExists) {
        recoveryAction = 'RESTART'
        missingChunks = upload.chunks.map(c => c.chunkIndex)
      } else if (fileSizeOnDisk < upload.fileSize) {
        // File exists but incomplete
        recoveryAction = 'RESUME'
        missingChunks = upload.chunks
          .filter(c => c.status !== 'SUCCESS')
          .map(c => c.chunkIndex)
      } else {
        // File exists and size matches, but status is not COMPLETED
        recoveryAction = 'FINALIZE'
      }
    } else if (upload.status === 'FAILED') {
      recoveryAction = 'RESTART'
      missingChunks = upload.chunks.map(c => c.chunkIndex)
    }

    recoveryInfo['recoveryAction'] = recoveryAction
    recoveryInfo['missingChunks'] = missingChunks
    recoveryInfo['missingChunksCount'] = missingChunks.length

    return NextResponse.json({
      success: true,
      recoveryInfo
    })
  } catch (error) {
    console.error('Recovery check error:', error)
    return NextResponse.json(
      {
        error: 'Internal server error',
        details: error instanceof Error ? error.message : 'Unknown error'
      },
      { status: 500 }
    )
  }
}

// Recover an upload after server crash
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

    const tempFilePath = join(UPLOADS_DIR, `${uploadId}.temp`)

    // Check file status
    let fileExists = existsSync(tempFilePath)
    let fileSizeOnDisk = fileExists ? statSync(tempFilePath).size : 0

    let recoveryStatus: string
    let actionTaken: string

    if (upload.status === 'COMPLETED') {
      recoveryStatus = 'ALREADY_COMPLETED'
      actionTaken = 'NO_ACTION'
    } else if (!fileExists) {
      // File doesn't exist - need to restart
      recoveryStatus = 'FILE_MISSING'
      actionTaken = 'READY_TO_RESTART'

      // Update status to UPLOADING so frontend can restart
      await db.upload.update({
        where: { id: uploadId },
        data: {
          status: 'UPLOADING',
          uploadedChunks: 0
        }
      })
    } else if (fileSizeOnDisk < upload.fileSize) {
      // File exists but incomplete - can resume
      recoveryStatus = 'FILE_INCOMPLETE'
      actionTaken = 'READY_TO_RESUME'

      // Update status to UPLOADING
      await db.upload.update({
        where: { id: uploadId },
        data: {
          status: 'UPLOADING'
        }
      })
    } else {
      // File exists and complete - try to finalize
      recoveryStatus = 'FILE_COMPLETE'
      actionTaken = 'READY_TO_FINALIZE'

      await db.upload.update({
        where: { id: uploadId },
        data: {
          status: 'UPLOADING'
        }
      })
    }

    // Get current chunk statuses
    const successChunks = upload.chunks.filter(c => c.status === 'SUCCESS').length
    const failedChunks = upload.chunks.filter(c => c.status === 'ERROR').length
    const pendingChunks = upload.chunks.filter(c => c.status === 'PENDING').length

    return NextResponse.json({
      success: true,
      uploadId,
      recoveryStatus,
      actionTaken,
      fileExists,
      fileSizeOnDisk,
      expectedFileSize: upload.fileSize,
      chunks: {
        total: upload.totalChunks,
        success: successChunks,
        failed: failedChunks,
        pending: pendingChunks
      },
      uploadStatus: upload.status
    })
  } catch (error) {
    console.error('Recovery action error:', error)
    return NextResponse.json(
      {
        error: 'Internal server error',
        details: error instanceof Error ? error.message : 'Unknown error'
      },
      { status: 500 }
    )
  }
}
