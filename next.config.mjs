/** @type {import('next').NextConfig} */
const nextConfig = {
  experimental: {
    // Las hojas de vida llegan por server actions. El límite por defecto es
    // 1 MB; Vercel no acepta cuerpos de más de 4.5 MB en ninguna función.
    serverActions: { bodySizeLimit: "4.5mb" },
  },
  images: {
    remotePatterns: [
      {
        protocol: "https",
        hostname: "hwdhpusgigyzopdlkfep.supabase.co",
        pathname: "/storage/v1/object/public/**",
      },
    ],
  },
};

export default nextConfig;
