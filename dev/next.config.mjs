import { withPayload } from '@payloadcms/next/withPayload'

/** @type {import('next').NextConfig} */
const nextConfig = {
  // portless serves the dev app at http://payload-payments.localhost (and *.payload-payments.localhost for worktrees)
  allowedDevOrigins: ['payload-payments.localhost', '*.payload-payments.localhost', 'payload-payments-e2e.localhost'],
  webpack: (webpackConfig) => {
    webpackConfig.resolve.extensionAlias = {
      '.cjs': ['.cts', '.cjs'],
      '.js': ['.ts', '.tsx', '.js', '.jsx'],
      '.mjs': ['.mts', '.mjs'],
    }
    return webpackConfig
  },
  serverExternalPackages: ['mongodb-memory-server', 'embedded-postgres', 'miniflare'],
}

export default withPayload(nextConfig, { devBundleServerPackages: false })
