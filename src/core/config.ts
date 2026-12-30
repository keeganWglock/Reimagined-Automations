/**
 * Purpose: Holds server IDs, channel IDs, roles, asset paths, package settings, and affiliate listings.
 * Edit: Update IDs and content here when the Discord server or branding changes.
 * Stability: High: incorrect IDs can break live routing and permissions.
 * Data: Static guild/channel/role IDs; no runtime writes.
 * Debug: Check the relevant Discord ID and bot permissions before changing routing.
 */
// Edit server IDs and asset paths here when moving the bot to another guild.
// Stability: high impact; every live panel and permission check uses these IDs.
export const config = {
  guildId: "1552418272664748052",
  brand: {
    name: "Reimagined Designs",
    tagline: "Bringing your imagination to life",
  },
  channels: {
    dashboard: "1585452757417070774",
    notices: "1585452669567373402",
    marketplace: "1585452780569497690",
    marketplaceLogs: "1587384364725960795",
    advertisements: "1587388248471380019",
    paidChannelCategory: "1587396191920980050",
    reviewDashboard: "1585453103824502834", // Existing feedback channel; change if separate.
    reviewLogs: "1585453103824502834",
    affiliates: "1585452822848077865",
    services: "1585453045712420884",
    courses: "1585453062489899170",
    supporters: "1585453087416651867",
    purchaseLogs: "1585455593123221617",
    payoutLogs: "1586685284546904155",
    feedback: "1585453103824502834",
    portfolios: "1585453021125550312",
    chat: "1585453936750501909",
    suggestions: "1585453997219909835",
    employeeApplicationLogs: "1586967172524281916",
    designerApplicationLogs: "1586967192736501881",
    packerApplicationLogs: "1586978927338065940",
    packerApplication: "1585453618553823253",
    verification: "1558570117405737173",
  },
  roles: {
    communityMember: "1553030030097907833",
    unverified: "1558556095650340885",
    executive: "1552418831480262656",
    coExecutive: "1552418862018994196",
    executivesBoard: "1552418628454973600",
    manager: "1585424977153228800",
    supervisor: "1585424977874784337",
  },
  links: {
    robloxGroup:
      "https://www.roblox.com/communities/766046325/Reimagined-Designs",
  },
  assets: {
    marketplaceBanner: "assets/banners/RD_Marketplace.webp",
    reviewBanner: "assets/banners/RD_Information.webp",
    dashboardBanner: "assets/banners/RD_Dashboard.webp",
    verificationBanner: "assets/banners/RD_Verification.webp",
    affiliatesBanner: "assets/banners/RD_Affiliates.webp",
    portfolioBanner: "assets/banners/RD_Portfolio.webp",
    applicationBanner: "assets/banners/RD_Application.webp",
    packagesBanner: "assets/banners/RD_Packages.webp",
    statusBanner: "assets/banners/RD_Status.webp",
    transcriptBanner: "assets/banners/RD_Transcripts.webp",
    footerBanner: "assets/banners/RD_Footer.webp",
    emojis: "assets/emojis",
  },
  marketplace: {
    // Marketplace checkout uses the shared rotation pool.
    paymentsEnabled: true as boolean,
    membershipRole: "1564756010986377346",
    timezone: "America/New_York",
    intervalDays: 2,
    paidChannelDays: 30,
  },
  portfolios: {
    tags: { Liveries: "1587008973650001942", Clothing: "1587009009607778467", Graphics: "1587009048694489150", Development: "1587009114477957170" },
  },
  applications: {
    // Acceptance roles and field-specific roles are assigned only upon executive approval.
    employeeRoles: ["1585424980861124648", "1585424982127943730", "1585425812981817496", "1585424991468527656", "1585425815804453035"] as string[],
    designerRoles: ["1585424984636002475", "1585424984103452692", "1585425812209799361", "1585424991468527656", "1585425815804453035"] as string[],
    packerRoles: ["1585424985047179377", "1585425812981817496", "1585424991468527656", "1585425813854228530"] as string[],
    // Dedicated packer team role, used to gate submission/configuration once set.
    packerAccessRole: "1585424985047179377" as string,
    // Optional additional packer roles per accepted field.
    packerFieldRoles: { Liveries: ["1585424985772654612"], Clothing: ["1585424987106443377"], Branding: ["1585424990046523392"], Development: ["1585424990700838953"] } as Record<string, string[]>,
    designerFieldRoles: { Liveries: ["1585424993578389625"], Clothing: ["1585425808468484186"], Graphics: ["1585425808745562192"], Development: ["1585425810137808917"] } as Record<string, string[]>,
    reviewerRoles: ["1552418628454973600"] as string[],
    retryHours: 24,
  },
  commands: {
    fundsRole: "1552418628454973600",
    creditAddRole: "1585424977153228800",
    creditRemoveRole: "1585424977153228800",
    creditHistoryRole: "1585424977153228800",
    creditViewOthersRole: "1585424977153228800",
    creditLogChannel: "1585455619979214848",
  },
  packages: {
    requestPanelChannel: "1585454212333047969",
    reviewChannel: "1586174686755029107",
    listingChannels: {
      Liveries: "1585453648467595437",
      Clothing: "1585453679883067423",
      Development: "1585453802348224522",
      Branding: "1585453827753250916",
    },
    customizationTicketCategory: "1585454162915627108",
    logChannel: "1585454620954599518",
    robloxGroupId: "766046325",
    // Only this Discord account can replace the Roblox cookie through the bot's DM.
    robloxCookieOwnerDiscordId: "790316980209057812",
    // Asset CreatorTargetId points to this group; Creator.Id is a separate record ID.
    paymentGroupId: "766046325",
    // Only these group-owned classic shirts may be repriced for package checkout.
    paymentShirtUrls: [
      "https://www.roblox.com/catalog/111904184269048",
      "https://www.roblox.com/catalog/80251391657256",
      "https://www.roblox.com/catalog/111013421899423",
      "https://www.roblox.com/catalog/104790777799466",
      "https://www.roblox.com/catalog/102809475915962",
      "https://www.roblox.com/catalog/102922720220073",
      "https://www.roblox.com/catalog/138559674873274",
      "https://www.roblox.com/catalog/71225730701239",
      "https://www.roblox.com/catalog/126267302952947",
      "https://www.roblox.com/catalog/73906263929905",
    ],
  },
} as const;

export type AffiliateListing = {
  name: string;
  description: string;
  inviteUrl: string;
  iconFile?: string;
  iconUrl?: string;
};

// Edit this list to add, remove, or change affiliate cards.
export const affiliateListings: AffiliateListing[] = [
  {
    name: "Arizona State Roleplay",
    description:
      "Arizona State Roleplay is a VC Only community dedicated to providing realistic, professional, and enjoyable roleplay experiences. **Don't miss out! Active sessions, immersive roleplay, professional departments, and endless opportunities are just one click away!**",
    inviteUrl: "https://discord.gg/arizona",
    iconFile: "assets/affiliates/arizona-state-roleplay.png",
  },
];
