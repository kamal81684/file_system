import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { existsSync, unlinkSync, readdirSync } from 'fs'
import { join } from 'path'

const UPLOADS_DIR = process.env.UPLOADS_DIR || '/tmp/uploads'

// Define orphaned uploads: uploads that are UPLOADING or PROCESSING for > 24 hours
const ORPHAN_THRESHOLD_HOURS = 24

export async function POST(request: NextRequest) {
  try {
    const body = await request.json()
    const { uploadId } = body

    const thresholdDate = new Date()
    thresholdDate.setHours(thresholdDate.getHours() - ORPHAN_THRESHOLD_HOURS)

    let deletedUploads: any[] = []
    let deletedFiles: string[] = []

    if (uploadId) {
      // Cleanup specific upload
      const upload = await db.upload.findUnique({
        where: { id: uploadId }
      })

      if (upload) {
        // Only cleanup if upload is in an incomplete state
        if (upload.status === 'UPLOADING' || upload.status === 'PROCESSING' || upload.status === 'FAILED') {
          const tempFilePath = join(UPLOADS_DIR, `${uploadId}.temp`)

          if (existsSync(tempFilePath)) {
            try {
              unlinkSync(tempFilePath)
              deletedFiles.push(tempFilePath)
            } catch (fileError) {
              console.error('Failed to delete file:', fileError)
            }
          }

          // Delete database record (cascade will delete chunks)
          await db.upload.delete({
            where: { id: uploadId }
          })

          deletedUploads.push(upload)
        }
      }
    } else {
      // Cleanup all orphaned uploads
      const orphanedUploads = await db.upload.findMany({
        where: {
          status: {
            in: ['UPLOADING', 'PROCESSING', 'FAILED']
          },
          createdAt: {
            lt: thresholdDate
          }
        }
      })

      for (const upload of orphanedUploads) {
        const tempFilePath = join(UPLOADS_DIR, `${upload.id}.temp`)

        if (existsSync(tempFilePath)) {
          try {
            unlinkSync(tempFilePath)
            deletedFiles.push(tempFilePath)
          } catch (fileError) {
            console.error('Failed to delete file:', fileError)
          }
        }

        deletedUploads.push(upload)
      }

      // Batch delete orphaned uploads from database
      if (orphanedUploads.length > 0) {
        await db.upload.deleteMany({
          where: {
            id: {
              in: orphanedUploads.map(u => u.id)
            }
          }
        })
      }

      // Also cleanup orphaned files in upload directory
      // that don't have corresponding database records
      try {
        if (existsSync(UPLOADS_DIR)) {
          const files = readdirSync(UPLOADS_DIR)
          const activeUploadIds = await db.upload.findMany({
            where: {
              status: {
                in: ['UPLOADING', 'PROCESSING', 'COMPLETED']
              }
            },
            select: { id: true }
          })

          const activeIds = new Set(activeUploadIds.map(u => u.id))

          for (const file of files) {
            if (file.endsWith('.temp')) {
              const uploadId = file.replace('.temp', '')

              if (!activeIds.has(uploadId)) {
                const filePath = join(UPLOADS_DIR, file)
                try {
                  unlinkSync(filePath)
                  deletedFiles.push(filePath)
                } catch (fileError) {
                  console.error('Failed to delete orphaned file:', fileError)
                }
              }
            }
          }
        }
      } catch (dirError) {
        console.error('Failed to scan upload directory:', dirError)
      }
    }

    return NextResponse.json({
      success: true,
      deletedUploads: deletedUploads.length,
      deletedFiles: deletedFiles.length,
      uploads: deletedUploads.map(u => ({
        id: u.id,
        filename: u.filename,
        status: u.status,
        createdAt: u.createdAt
      }))
    })
  } catch (error) {
    console.error('Cleanup error:', error)
    return NextResponse.json(
      {
        error: 'Internal server error',
        details: error instanceof Error ? error.message : 'Unknown error'
      },
      { status: 500 }
    )
  }
}

// GET endpoint to list orphaned uploads
export async function GET(request: NextRequest) {
  try {
    const thresholdDate = new Date()
    thresholdDate.setHours(thresholdDate.getHours() - ORPHAN_THRESHOLD_HOURS)

    const orphanedUploads = await db.upload.findMany({
      where: {
        status: {
          in: ['UPLOADING', 'PROCESSING', 'FAILED']
        },
        createdAt: {
          lt: thresholdDate
        }
      },
      include: {
        chunks: true
      }
    })

    const totalSize = orphanedUploads.reduce((sum, u) => sum + u.fileSize, 0)

    return NextResponse.json({
      orphanedUploads: orphanedUploads.length,
      totalChunks: orphanedUploads.reduce((sum, u) => sum + u.chunks.length, 0),
      uploadedChunks: orphanedUploads.reduce((sum, u) => sum + u.uploadedChunks, 0),
      totalSize,
      uploads: orphanedUploads.map(u => ({
        id: u.id,
        filename: u.filename,
        status: u.status,
        fileSize: u.fileSize,
        uploadedChunks: u.uploadedChunks,
        totalChunks: u.totalChunks,
        createdAt: u.createdAt
      }))
    })
  } catch (error) {
    console.error('Get orphaned uploads error:', error)
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    )
  }
}
