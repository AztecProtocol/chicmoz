import { OpenAPIObject } from "openapi3-ts/oas31";
import { PUBLIC_API_KEY } from "../../environment.js";
import { openApiPaths } from "./routes/index.js";

export const genereateOpenApiSpec = (): OpenAPIObject => ({
  openapi: "3.1.0",
  info: {
    title: "Aztec Scan API",
    version: process.env.VERSION_STRING ?? "VERSION NOT SET",
    description: `API for exploring Aztec Network. Please note that this is a work in progress and the API is subject to change.

Currently there is no sign-up process for an API key. There will however be rate limits in place.

This is also subject to change, and the latest updates on this will always be available here.

A JSON body (\`Content-Type: application/json\`) that is not a valid JSON object or array, or a path parameter that is not valid percent-encoded UTF-8, answers 400 with a \`message\`. A body of a media type the route parses, in an unsupported charset or with a \`Content-Encoding\` other than \`gzip\`, \`deflate\` or \`identity\`, answers 415 with a \`message\`. A form body (\`application/x-www-form-urlencoded\`) nested more than 32 levels deep answers 400 with a \`message\`. A parameter that fails schema validation, such as a negative block height, answers 400 with \`{"message": "Schema validation error", "errors": [...]}\`; a bigint bound in an issue is given as a decimal string. A request the schema accepts is refused the same way when a string it keeps holds U+0000 or an unpaired UTF-16 surrogate, with one issue, at the path of the first such string.

Experimental SDK can be found here: [aztec-scan-sdk](https://github.com/aztec-scan/aztec-scan-sdk)`,
    contact: {
      name: "Github",
      url: "https://github.com/AztecProtocol/chicmoz",
    },
  },
  servers: [
    {
      url: "https://api.aztecscan.xyz/v1/{apiKey}",
      description: "Mainnet Aztecscan API",
      variables: {
        apiKey: {
          default: PUBLIC_API_KEY,
          description: "Aztecscan API key",
        },
      },
    },
    {
      url: "https://api.mainnet.aztecscan.xyz/v1/{apiKey}",
      description: "Mainnet Aztecscan API alias",
      variables: {
        apiKey: {
          default: PUBLIC_API_KEY,
          description: "Aztecscan API key",
        },
      },
    },
    {
      url: "https://api.testnet.aztecscan.xyz/v1/{apiKey}",
      description: "Testnet Aztecscan API",
      variables: {
        apiKey: {
          default: PUBLIC_API_KEY,
          description: "Aztecscan API key",
        },
      },
    },
    {
      url: "https://api.devnet.aztecscan.xyz/v1/{apiKey}",
      description: "Devnet Aztecscan API",
      variables: {
        apiKey: {
          default: PUBLIC_API_KEY,
          description: "Aztecscan API key",
        },
      },
    },
  ],
  externalDocs: {
    description: "Experimental Aztec Scan SDK",
    url: "https://github.com/aztec-scan/aztec-scan-sdk",
  },
  // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
  paths: openApiPaths,
});
