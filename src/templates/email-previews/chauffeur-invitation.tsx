import type { ChauffeurInvitationEmailProps } from "../emails";
import { ChauffeurInvitationEmail } from "../emails";

export default function ChauffeurInvitationPreview(props: Partial<ChauffeurInvitationEmailProps>) {
  return <ChauffeurInvitationEmail {...ChauffeurInvitationPreview.PreviewProps} {...props} />;
}

ChauffeurInvitationPreview.PreviewProps = {
  recipientName: "Seyi Balogun",
  fleetOwnerName: "Premier Fleet Lagos",
  inviteUrl: "https://tripdly.com/chauffeur/onboarding?token=sample-token",
};
