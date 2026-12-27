import { config } from "./config.js";
// Order configuration is separate so existing server, package and credit settings stay intact.
export const serviceNames = ["Liveries", "Clothing", "Graphics", "Development"] as const;
export type ServiceName = (typeof serviceNames)[number];
export const statusNames = ["opened", "delayed", "closed", "reimagined"] as const;
export type ServiceStatus = (typeof statusNames)[number];
export const serviceConfig = {
  membershipRole: "1564756010986377346",
  categories: {
    Liveries: "1585457514881753128",
    Clothing: "1585457587657248778",
    Graphics: "1585457656506884209",
    Development: "1585457721736560750",
  },
  // Only the matching department is pinged or allowed to claim its orders.
  designerRole: "1585424984103452692",
  designerRoles: {
    Liveries: "1585424993578389625",
    Clothing: "1585425808468484186",
    Graphics: "1585425808745562192",
    Development: "1585425810137808917",
  } as Record<ServiceName, string>,
  employeeRoles: [] as string[],
  logChannel: "1585454620954599518", // Completed sale logs (separate from transcripts).
  transcriptChannel: "1585455695845925007",
  transcriptBanner: "assets/banners/RD_Services_Log.webp",
  // Shared ten-shirt pool; package and service checkouts coordinate durable reservations.
  paymentShirtUrls: config.packages.paymentShirtUrls,
  // Filenames without .png, left to right; edit to match your assets. Underscores and hyphens are also detected.
  statusEmojiParts: {
    opened: ["opened1", "opened2", "opened3"],
    delayed: ["delayed1", "delayed2", "delayed3"],
    closed: ["closed1", "closed2", "closed3"],
    reimagined: ["reimagined1", "reimagined2", "reimagined3"],
  } as Record<ServiceStatus, string[]>,
  servicesBanner: "assets/banners/RD_Services.webp",
  statusBanner: "assets/banners/RD_Services.webp",
} as const;
