import type { ChauffeurDecisionEmailProps } from "../emails";
import { ChauffeurDecisionEmail } from "../emails";

export default function ChauffeurDecisionPreview(props: Partial<ChauffeurDecisionEmailProps>) {
  return <ChauffeurDecisionEmail {...ChauffeurDecisionPreview.PreviewProps} {...props} />;
}

ChauffeurDecisionPreview.PreviewProps = {
  decision: "APPROVED" as const,
  recipientName: "Seyi Balogun",
};
