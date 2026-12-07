import { ModelProviderAccountAdapterRegistry } from "./model-provider-account-adapters";
import { OpenAIModelProviderAccountAdapter } from "./model-provider-account-openai-adapter";
import { XaiModelProviderAccountAdapter } from "./model-provider-account-xai-adapter";
import { AnthropicModelProviderAccountAdapter } from "./model-provider-account-anthropic-adapter";
import { AmazonBedrockModelProviderAccountAdapter } from "./model-provider-account-amazon-bedrock-adapter";
import { GoogleVertexModelProviderAccountAdapter } from "./model-provider-account-google-vertex-adapter";

export const modelProviderAccountAdapterRegistry = new ModelProviderAccountAdapterRegistry([
  new OpenAIModelProviderAccountAdapter(),
  new XaiModelProviderAccountAdapter(),
  new AnthropicModelProviderAccountAdapter(),
  new GoogleVertexModelProviderAccountAdapter(),
  new AmazonBedrockModelProviderAccountAdapter(),
]);
