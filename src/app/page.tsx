'use client'

import { useState, useRef, useCallback, useEffect } from 'react'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Progress } from '@/components/ui/progress'
import { Upload, Play, Pause, RefreshCw, CheckCircle, XCircle, Clock } from 'lucide-react'
import { cn } from '@/lib/utils'

const CHUNK_SIZE = 5 * 1024 * 1024 // 5MB
const MAX_CONCURRENT_UPLOADS = 3
const MAX_RETRIES = 3

type ChunkStatus = 'PENDING' | 'UPLOADING' | 'SUCCESS' | 'ERROR'

interface ChunkInfo {
  index: number
  status: ChunkStatus
  retryCount: number
  progress: number
  actualSize: number // Actual bytes in this chunk
}

interface UploadMetrics {
  uploadSpeed: number // MB/s
  estimatedTimeRemaining: number // seconds
  totalUploaded: number // bytes
}

export default function LargeFileUploader() {
  const [file, setFile] = useState<File | null>(null)
  const [uploadId, setUploadId] = useState<string | null>(null)
  const [chunks, setChunks] = useState<ChunkInfo[]>([])
  const [isUploading, setIsUploading] = useState(false)
  const [isPaused, setIsPaused] = useState(false)
  const [overallProgress, setOverallProgress] = useState(0)
  const [metrics, setMetrics] = useState<UploadMetrics>({
    uploadSpeed: 0,
    estimatedTimeRemaining: 0,
    totalUploaded: 0
  })
  const [fileHash, setFileHash] = useState<string | null>(null)
  const [zipContents, setZipContents] = useState<any>(null)
  const [error, setError] = useState<string | null>(null)
  const [isInitializing, setIsInitializing] = useState(false)

  const abortControllerRef = useRef<AbortController | null>(null)
  const uploadStartTimeRef = useRef<number | null>(null)
  const lastProgressUpdateRef = useRef<number>(Date.now())
  const lastUploadedBytesRef = useRef<number>(0)

  // Generate a simple hash for the file (based on name + size) - Unicode-safe
  const generateFileHash = useCallback((file: File): string => {
    // Create a string from file properties
    const fileString = `${file.name}-${file.size}-${file.lastModified}`

    // Use Web Crypto API for proper hashing (supports Unicode)
    // Fallback to simple encoding if crypto API is not available
    if (typeof window !== 'undefined' && window.crypto && window.crypto.subtle) {
      // Convert string to bytes using TextEncoder (UTF-8)
      const encoder = new TextEncoder()
      const data = encoder.encode(fileString)

      // Simple hash function (since Web Crypto is async, we'll use a sync alternative)
      let hash = 0
      for (let i = 0; i < data.length; i++) {
        const char = data[i]
        hash = ((hash << 5) - hash) + char
        hash = hash & hash // Convert to 32bit integer
      }

      // Convert to hex string
      return Math.abs(hash).toString(16) + '-' + file.size.toString(16)
    }

    // Fallback: Use encodeURIComponent which handles Unicode properly
    const encoded = encodeURIComponent(fileString)

    // Create simple hash from encoded string
    let hash = 0
    for (let i = 0; i < encoded.length; i++) {
      const char = encoded.charCodeAt(i)
      hash = ((hash << 5) - hash) + char
      hash = hash & hash // Convert to 32bit integer
    }

    return Math.abs(hash).toString(16) + '-' + file.size.toString(16)
  }, [])

  // Initialize upload and check for existing partial uploads
  const initializeUpload = async (selectedFile: File) => {
    setIsInitializing(true)
    setError(null)

    try {
      const hash = generateFileHash(selectedFile)
      setFileHash(hash)

      // Check for existing upload
      const response = await fetch('/api/upload/handshake', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filename: selectedFile.name,
          fileSize: selectedFile.size,
          fileHash: hash
        })
      })

      if (!response.ok) {
        throw new Error('Failed to initialize upload')
      }

      const data = await response.json()

      // Calculate total chunks
      const totalChunks = Math.ceil(selectedFile.size / CHUNK_SIZE)
      const uploadId = data.uploadId
      const existingChunks = new Set(data.existingChunks?.map((c: any) => c.chunkIndex) || [])

      setUploadId(uploadId)

      // Initialize chunk statuses
      const chunkList: ChunkInfo[] = []
      for (let i = 0; i < totalChunks; i++) {
        const start = i * CHUNK_SIZE
        const end = Math.min(start + CHUNK_SIZE, selectedFile.size)
        const chunkSize = end - start

        chunkList.push({
          index: i,
          status: existingChunks.has(i) ? 'SUCCESS' : 'PENDING',
          retryCount: 0,
          progress: existingChunks.has(i) ? 100 : 0,
          actualSize: chunkSize
        })
      }
      setChunks(chunkList)

      // Calculate initial progress
      const uploadedChunks = chunkList.filter(c => c.status === 'SUCCESS').length
      setOverallProgress((uploadedChunks / totalChunks) * 100)

      // Calculate actual uploaded bytes
      const actualUploadedBytes = chunkList
        .filter(c => c.status === 'SUCCESS')
        .reduce((sum, c) => sum + c.actualSize, 0)

      setMetrics(prev => ({
        ...prev,
        totalUploaded: actualUploadedBytes
      }))

      setFile(selectedFile)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to initialize upload')
    } finally {
      setIsInitializing(false)
    }
  }

  // Upload a single chunk with retry logic
  const uploadChunk = async (chunkIndex: number, retryCount = 0): Promise<void> => {
    if (!file || !uploadId || isPaused) return

    const chunkData = chunks[chunkIndex]
    if (!chunkData || chunkData.status === 'SUCCESS') return

    // Update chunk status to UPLOADING
    setChunks(prev => prev.map(c =>
      c.index === chunkIndex ? { ...c, status: 'UPLOADING', retryCount } : c
    ))

    try {
      // Calculate chunk start and end
      const start = chunkIndex * CHUNK_SIZE
      const end = Math.min(start + CHUNK_SIZE, file.size)
      const chunkBlob = file.slice(start, end)

      const formData = new FormData()
      formData.append('uploadId', uploadId)
      formData.append('chunkIndex', chunkIndex.toString())
      formData.append('file', chunkBlob)
      formData.append('fileHash', fileHash || '')

      const response = await fetch('/api/upload/chunk', {
        method: 'POST',
        body: formData
      })

      if (!response.ok) {
        throw new Error(`Upload failed with status ${response.status}`)
      }

      // Update chunk status to SUCCESS
      const actualChunkSize = end - start
      setChunks(prev => {
        const newChunks = prev.map(c =>
          c.index === chunkIndex ? {
            ...c,
            status: 'SUCCESS',
            progress: 100,
            actualSize: actualChunkSize
          } : c
        )

        // Recalculate total uploaded bytes from all SUCCESS chunks to avoid double-counting
        const totalUploadedBytes = newChunks
          .filter(c => c.status === 'SUCCESS')
          .reduce((sum, c) => sum + c.actualSize, 0)

        setMetrics(prev => ({
          ...prev,
          totalUploaded: totalUploadedBytes
        }))

        return newChunks
      })
    } catch (err) {
      console.error(`Chunk ${chunkIndex} upload failed:`, err)

      // Retry logic with exponential backoff
      if (retryCount < MAX_RETRIES) {
        const backoffDelay = Math.pow(2, retryCount) * 1000 // 1s, 2s, 4s

        await new Promise(resolve => setTimeout(resolve, backoffDelay))

        setChunks(prev => prev.map(c =>
          c.index === chunkIndex ? { ...c, status: 'PENDING' } : c
        ))

        return uploadChunk(chunkIndex, retryCount + 1)
      } else {
        // Mark as error after max retries
        setChunks(prev => prev.map(c =>
          c.index === chunkIndex ? { ...c, status: 'ERROR' } : c
        ))

        throw err
      }
    }
  }

  // Manage concurrent uploads
  const processQueue = useCallback(async () => {
    if (!file || isPaused || !isUploading) return

    const pendingChunks = chunks.filter(c => c.status === 'PENDING')
    const uploadingChunks = chunks.filter(c => c.status === 'UPLOADING')

    if (pendingChunks.length === 0 && uploadingChunks.length === 0) {
      // All chunks uploaded, finalize
      if (chunks.every(c => c.status === 'SUCCESS')) {
        await finalizeUpload()
      }
      return
    }

    // Start new uploads if under the concurrent limit
    const availableSlots = MAX_CONCURRENT_UPLOADS - uploadingChunks.length
    const chunksToUpload = pendingChunks.slice(0, availableSlots)

    if (chunksToUpload.length > 0) {
      const uploadPromises = chunksToUpload.map(chunk => uploadChunk(chunk.index))
      await Promise.all(uploadPromises)

      // Continue processing
      processQueue()
    }
  }, [file, isPaused, isUploading, chunks, fileHash])

  // Update progress and metrics
  useEffect(() => {
    if (!file || chunks.length === 0) return

    const successChunks = chunks.filter(c => c.status === 'SUCCESS').length
    const progress = (successChunks / chunks.length) * 100
    setOverallProgress(progress)

    // Calculate metrics
    const now = Date.now()
    const timeElapsed = (now - lastProgressUpdateRef.current) / 1000 // seconds
    const bytesSinceLastUpdate = metrics.totalUploaded - lastUploadedBytesRef.current

    if (timeElapsed >= 1) { // Update every second
      const uploadSpeed = (bytesSinceLastUpdate / timeElapsed) / (1024 * 1024) // MB/s

      // Calculate actual remaining bytes based on chunk sizes
      const remainingBytes = chunks
        .filter(c => c.status !== 'SUCCESS')
        .reduce((sum, c) => sum + c.actualSize, 0)

      const estimatedTime = uploadSpeed > 0 ? remainingBytes / (uploadSpeed * 1024 * 1024) : 0

      setMetrics(prev => ({
        ...prev,
        uploadSpeed,
        estimatedTimeRemaining: estimatedTime
      }))

      lastProgressUpdateRef.current = now
      lastUploadedBytesRef.current = metrics.totalUploaded
    }
  }, [chunks, file, metrics.totalUploaded])

  // Process upload queue when state changes
  useEffect(() => {
    if (isUploading && !isPaused) {
      processQueue()
    }
  }, [isUploading, isPaused, processQueue])

  // Start upload
  const startUpload = () => {
    if (!file || !uploadId) return

    setIsUploading(true)
    setIsPaused(false)
    uploadStartTimeRef.current = Date.now()
    lastProgressUpdateRef.current = Date.now()
    lastUploadedBytesRef.current = metrics.totalUploaded
  }

  // Pause upload
  const pauseUpload = () => {
    setIsPaused(true)
  }

  // Resume upload
  const resumeUpload = () => {
    setIsPaused(false)
  }

  // Finalize upload
  const finalizeUpload = async () => {
    if (!uploadId) return

    try {
      const response = await fetch('/api/upload/finalize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ uploadId })
      })

      if (!response.ok) {
        throw new Error('Failed to finalize upload')
      }

      const data = await response.json()
      setZipContents(data.zipContents)
      setIsUploading(false)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to finalize upload')
    }
  }

  // Handle file selection
  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const selectedFile = e.target.files?.[0]
    if (selectedFile) {
      await initializeUpload(selectedFile)
    }
  }

  // Format bytes to human readable
  const formatBytes = (bytes: number): string => {
    if (bytes === 0) return '0 Bytes'
    const k = 1024
    const sizes = ['Bytes', 'KB', 'MB', 'GB']
    const i = Math.floor(Math.log(bytes) / Math.log(k))
    return Math.round((bytes / Math.pow(k, i)) * 100) / 100 + ' ' + sizes[i]
  }

  // Format time remaining
  const formatTimeRemaining = (seconds: number): string => {
    if (!isFinite(seconds) || seconds < 0) return '--:--'
    const hrs = Math.floor(seconds / 3600)
    const mins = Math.floor((seconds % 3600) / 60)
    const secs = Math.floor(seconds % 60)

    if (hrs > 0) {
      return `${hrs}:${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`
    }
    return `${mins}:${secs.toString().padStart(2, '0')}`
  }

  const getChunkStatusIcon = (status: ChunkStatus) => {
    switch (status) {
      case 'SUCCESS':
        return <CheckCircle className="w-4 h-4 text-green-500" />
      case 'ERROR':
        return <XCircle className="w-4 h-4 text-red-500" />
      case 'UPLOADING':
        return <RefreshCw className="w-4 h-4 text-blue-500 animate-spin" />
      case 'PENDING':
      default:
        return <Clock className="w-4 h-4 text-gray-400" />
    }
  }

  const getChunkStatusColor = (status: ChunkStatus) => {
    switch (status) {
      case 'SUCCESS':
        return 'bg-green-100 border-green-300'
      case 'ERROR':
        return 'bg-red-100 border-red-300'
      case 'UPLOADING':
        return 'bg-blue-100 border-blue-300'
      case 'PENDING':
      default:
        return 'bg-gray-100 border-gray-300'
    }
  }

  return (
    <div className="min-h-screen flex flex-col bg-background">
      <main className="flex-1 container mx-auto p-6 max-w-6xl">
        <div className="mb-8">
          <h1 className="text-4xl font-bold mb-2">Large File Upload System</h1>
          <p className="text-muted-foreground">
            Upload large files ({'>1GB'}) with chunking, resumability, and fault tolerance
          </p>
        </div>

        <div className="grid gap-6">
          {/* Upload Selection Card */}
          <Card>
            <CardHeader>
              <CardTitle>File Selection</CardTitle>
              <CardDescription>
                Select a file to upload (supports files of any size, optimized for large files)
              </CardDescription>
            </CardHeader>
            <CardContent>
              <div className="flex flex-col gap-4">
                <input
                  type="file"
                  id="file-upload"
                  onChange={handleFileChange}
                  disabled={isInitializing || isUploading}
                  className="hidden"
                />
                <label htmlFor="file-upload">
                  <Button
                    asChild
                    disabled={isInitializing || isUploading}
                    className="w-full"
                  >
                    <span className="flex items-center gap-2">
                      <Upload className="w-4 h-4" />
                      {isInitializing ? 'Initializing...' : 'Select File'}
                    </span>
                  </Button>
                </label>

                {file && (
                  <div className="p-4 bg-muted rounded-lg">
                    <div className="grid grid-cols-2 gap-2 text-sm">
                      <div>
                        <span className="font-semibold">Filename:</span> {file.name}
                      </div>
                      <div>
                        <span className="font-semibold">Size:</span> {formatBytes(file.size)}
                      </div>
                      <div>
                        <span className="font-semibold">Type:</span> {file.type || 'Unknown'}
                      </div>
                      <div>
                        <span className="font-semibold">Chunks:</span> {chunks.length}
                      </div>
                    </div>
                  </div>
                )}

                {uploadId && (
                  <div className="flex gap-2">
                    {!isUploading && (
                      <Button onClick={startUpload} className="flex-1">
                        <Play className="w-4 h-4 mr-2" />
                        Start Upload
                      </Button>
                    )}
                    {isUploading && !isPaused && (
                      <Button onClick={pauseUpload} variant="outline" className="flex-1">
                        <Pause className="w-4 h-4 mr-2" />
                        Pause Upload
                      </Button>
                    )}
                    {isUploading && isPaused && (
                      <Button onClick={resumeUpload} className="flex-1">
                        <Play className="w-4 h-4 mr-2" />
                        Resume Upload
                      </Button>
                    )}
                  </div>
                )}

                {error && (
                  <div className="p-4 bg-red-50 border border-red-200 rounded-lg text-red-800">
                    <strong>Error:</strong> {error}
                  </div>
                )}
              </div>
            </CardContent>
          </Card>

          {/* Progress Card */}
          {file && chunks.length > 0 && (
            <Card>
              <CardHeader>
                <CardTitle>Upload Progress</CardTitle>
                <CardDescription>
                  Real-time progress and metrics
                </CardDescription>
              </CardHeader>
              <CardContent>
                <div className="space-y-6">
                  {/* Overall Progress */}
                  <div className="space-y-2">
                    <div className="flex justify-between text-sm">
                      <span>Overall Progress</span>
                      <span className="font-semibold">{overallProgress.toFixed(1)}%</span>
                    </div>
                    <Progress value={overallProgress} className="h-2" />
                    <div className="text-xs text-muted-foreground">
                      {chunks.filter(c => c.status === 'SUCCESS').length} of {chunks.length} chunks uploaded
                    </div>
                  </div>

                  {/* Live Metrics */}
                  <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
                    <div className="p-4 bg-muted rounded-lg text-center">
                      <div className="text-2xl font-bold">
                        {formatBytes(metrics.totalUploaded)}
                      </div>
                      <div className="text-xs text-muted-foreground">Uploaded</div>
                    </div>
                    <div className="p-4 bg-muted rounded-lg text-center">
                      <div className="text-2xl font-bold">
                        {metrics.uploadSpeed.toFixed(2)}
                      </div>
                      <div className="text-xs text-muted-foreground">MB/s</div>
                    </div>
                    <div className="p-4 bg-muted rounded-lg text-center">
                      <div className="text-2xl font-bold">
                        {formatTimeRemaining(metrics.estimatedTimeRemaining)}
                      </div>
                      <div className="text-xs text-muted-foreground">ETA</div>
                    </div>
                    <div className="p-4 bg-muted rounded-lg text-center">
                      <div className="text-2xl font-bold">
                        {chunks.filter(c => c.status === 'ERROR').length}
                      </div>
                      <div className="text-xs text-muted-foreground">Failed Chunks</div>
                    </div>
                  </div>

                  {/* Chunk Status Grid */}
                  <div>
                    <div className="flex items-center gap-4 mb-3">
                      <h3 className="font-semibold">Chunk Status Grid</h3>
                      <div className="flex items-center gap-2 text-xs">
                        <div className="flex items-center gap-1">
                          <Clock className="w-3 h-3 text-gray-400" />
                          <span>Pending</span>
                        </div>
                        <div className="flex items-center gap-1">
                          <RefreshCw className="w-3 h-3 text-blue-500" />
                          <span>Uploading</span>
                        </div>
                        <div className="flex items-center gap-1">
                          <CheckCircle className="w-3 h-3 text-green-500" />
                          <span>Success</span>
                        </div>
                        <div className="flex items-center gap-1">
                          <XCircle className="w-3 h-3 text-red-500" />
                          <span>Error</span>
                        </div>
                      </div>
                    </div>

                    <div className="grid grid-cols-10 sm:grid-cols-20 md:grid-cols-25 lg:grid-cols-30 gap-1 max-h-64 overflow-y-auto">
                      {chunks.map((chunk) => (
                        <div
                          key={chunk.index}
                          className={cn(
                            'aspect-square border rounded flex items-center justify-center',
                            getChunkStatusColor(chunk.status)
                          )}
                          title={`Chunk ${chunk.index + 1} - ${chunk.status}`}
                        >
                          <span className="text-xs">{chunk.index + 1}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              </CardContent>
            </Card>
          )}

          {/* ZIP Contents Card */}
          {zipContents && (
            <Card>
              <CardHeader>
                <CardTitle>ZIP Contents</CardTitle>
                <CardDescription>
                  Top-level files found in the uploaded ZIP archive
                </CardDescription>
              </CardHeader>
              <CardContent>
                <div className="space-y-2 max-h-96 overflow-y-auto">
                  {zipContents.map((item: any, index: number) => (
                    <div
                      key={index}
                      className="flex items-center gap-2 p-2 bg-muted rounded"
                    >
                      {item.directory ? (
                        <span className="text-lg">📁</span>
                      ) : (
                        <span className="text-lg">📄</span>
                      )}
                      <span className="text-sm font-mono">{item.name}</span>
                      {!item.directory && (
                        <span className="text-xs text-muted-foreground ml-auto">
                          {formatBytes(item.uncompressedSize || 0)}
                        </span>
                      )}
                    </div>
                  ))}
                </div>
              </CardContent>
            </Card>
          )}
        </div>
      </main>

      <footer className="border-t py-4 mt-auto">
        <div className="container mx-auto px-6 text-center text-sm text-muted-foreground">
          Large File Upload System - Chunked, Resumable, Fault-Tolerant
        </div>
      </footer>
    </div>
  )
}
