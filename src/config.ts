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
    affiliates: "1585452822848077865",
    services: "1585453045712420884",
    courses: "1585453062489899170",
    supporters: "1585453087416651867",
    feedback: "1585453103824502834",
    portfolios: "1585453021125550312",
    chat: "1585453936750501909",
    suggestions: "1585453997219909835",
    packerApplication: "1585453618553823253",
    verification: "1558570117405737173",
  },
  roles: {
    communityMember: "1553030030097907833",
    unverified: "1558556095650340885",
    executive: "1552418831480262656",
    coExecutive: "1552418862018994196",
    executivesBoard: "1552418628454973600",
  },
  links: {
    robloxGroup: "https://www.roblox.com/communities/766046325/Reimagined-Designs",
  },
  assets: {
    dashboardBanner: "assets/banners/RD_Dashboard.png",
    verificationBanner: "assets/banners/RD_Verification.png",
    affiliatesBanner: "assets/banners/RD_Affiliates.png",
    emojis: "assets/emojis",
  },
} as const;

export type AffiliateListing = {
  name: string;
  description: string;
  inviteUrl: string;
  iconFile?: string;
  iconUrl?: string;
};

export const affiliateListings: AffiliateListing[] = [
  {
    name: "Arizona State Roleplay",
    description:
      "Arizona State Roleplay is a VC Only community dedicated to providing realistic, professional, and enjoyable roleplay experiences. **Don't miss out! Active sessions, immersive roleplay, professional departments, and endless opportunities are just one click away!**",
    inviteUrl: "https://discord.gg/arizona",
    iconFile: "assets/affiliates/arizona-state-roleplay.png",
  },
];
