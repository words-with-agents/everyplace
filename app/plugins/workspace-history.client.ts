import { trackSkillFormHistory } from "../utils/workspace-navigation"

export default defineNuxtPlugin(() => trackSkillFormHistory(useRouter(), window))
