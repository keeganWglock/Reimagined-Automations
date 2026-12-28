/** Local Components V2 artwork. Package listings and sale logs opt out explicitly. */
import { AttachmentBuilder, ContainerBuilder, MediaGalleryBuilder, MediaGalleryItemBuilder, SeparatorBuilder, SeparatorSpacingSize } from "discord.js";
import { projectPath } from "./state.js";
import { config } from "./config.js";
import path from "node:path";
export function artwork(file: string) {
  return new MediaGalleryBuilder().addItems(new MediaGalleryItemBuilder().setURL(`attachment://${path.basename(file)}`));
}
export function artworkFile(file: string) {
  return new AttachmentBuilder(projectPath(file), { name: path.basename(file) });
}
export function appendFooter(container: ContainerBuilder) {
  container.addSeparatorComponents(new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Large));
  return container.addMediaGalleryComponents(artwork(config.assets.footerBanner));
}
export const footerFile = () => artworkFile(config.assets.footerBanner);
