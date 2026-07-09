import * as path from 'path';
import { Construct } from 'constructs';
import {
  Stack, StackProps, Duration, RemovalPolicy, CfnOutput, Aws,
  aws_lambda as lambda,
  aws_s3 as s3,
  aws_s3_deployment as s3deploy,
  aws_cloudfront as cf,
  aws_cloudfront_origins as origins,
  aws_iam as iam,
  aws_iottwinmaker as twinmaker,
  aws_cognito as cognito,
} from 'aws-cdk-lib';
import { HttpApi, CorsHttpMethod, HttpMethod } from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';

/**
 * Digital Twin — Predictive Maintenance demo stack.
 *
 *   Sensors → (IoT Core) → Lambda health-rul-api → HTTP API
 *   TwinMaker workspace + entity  (asset model / scene data)
 *   S3 + CloudFront                (hosts the single-page dashboard)
 *
 * Deliberately lightweight and low-cost: serverless, no always-on compute,
 * S3/CloudFront for static hosting, one small Python Lambda.
 */
export class DigitalTwinStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    const assetName = 'PUMP-CP-4021';

    /* ---------------- Lambda: health + RUL API ---------------- */
    const healthFn = new lambda.Function(this, 'HealthRulApi', {
      functionName: 'health-rul-api',
      runtime: lambda.Runtime.PYTHON_3_12,
      handler: 'handler.handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '../../lambda')),
      timeout: Duration.seconds(10),
      memorySize: 128,
      description: 'Computes Health Index + Remaining Useful Life for the digital twin demo',
    });

    const httpApi = new HttpApi(this, 'PdmHttpApi', {
      apiName: 'digital-twin-pdm-api',
      corsPreflight: {
        allowOrigins: ['*'],
        allowMethods: [CorsHttpMethod.POST, CorsHttpMethod.OPTIONS],
        allowHeaders: ['content-type'],
      },
    });
    httpApi.addRoutes({
      path: '/health',
      methods: [HttpMethod.POST],
      integration: new HttpLambdaIntegration('HealthIntegration', healthFn),
    });

    /* ---------------- IoT TwinMaker workspace + entity ---------------- */
    const twinBucket = new s3.Bucket(this, 'TwinMakerAssets', {
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
      enforceSSL: true,
    });

    const twinRole = new iam.Role(this, 'TwinMakerRole', {
      assumedBy: new iam.ServicePrincipal('iottwinmaker.amazonaws.com'),
    });
    // TwinMaker validates S3 access at workspace-create time; give it explicit
    // bucket + object permissions and ensure the policy lands FIRST.
    const twinGrant = twinBucket.grantReadWrite(twinRole);
    twinRole.addToPolicy(new iam.PolicyStatement({
      actions: ['s3:GetBucketLocation'],
      resources: [twinBucket.bucketArn],
    }));

    const workspace = new twinmaker.CfnWorkspace(this, 'PdmWorkspace', {
      workspaceId: 'DigitalTwinPdmDemo',
      s3Location: twinBucket.bucketArn,
      role: twinRole.roleArn,
      description: 'Digital twin predictive-maintenance demo workspace',
    });
    // Make sure the role's S3 policy exists before the workspace is created.
    twinGrant.applyBefore(workspace);
    workspace.node.addDependency(twinRole);

    const telemetryType = new twinmaker.CfnComponentType(this, 'PumpTelemetryType', {
      workspaceId: workspace.workspaceId,
      componentTypeId: 'com.demo.pump.telemetry',
      propertyDefinitions: {
        // Time-series properties are fed by an external connector (e.g. Timestream),
        // so TwinMaker requires isStoredExternally = true.
        vibration:   { dataType: { type: 'DOUBLE' }, isTimeSeries: true, isStoredExternally: true },
        temperature: { dataType: { type: 'DOUBLE' }, isTimeSeries: true, isStoredExternally: true },
        flow:        { dataType: { type: 'DOUBLE' }, isTimeSeries: true, isStoredExternally: true },
        healthIndex: { dataType: { type: 'DOUBLE' } },
        rulDays:     { dataType: { type: 'INTEGER' } },
      },
    });
    telemetryType.addDependency(workspace);

    // The telemetry component type has externally-stored time-series properties,
    // which makes it "abstract" until a Lambda data connector is attached
    // (the production step). For the demo the entity is created standalone; the
    // component type still lives in the workspace as the asset's data schema.
    const entity = new twinmaker.CfnEntity(this, 'PumpEntity', {
      workspaceId: workspace.workspaceId,
      entityId: assetName,
      entityName: 'Centrifugal Pump - Line 4',
      description: 'Digital twin asset. Attach PumpTelemetry component once a Timestream data connector is wired.',
    });
    entity.addDependency(telemetryType);

    /* ---------------- 3D scene assets + browser access (Cognito) ---------------- */
    // iot-app-kit loads the .glb directly from S3 in the browser, so allow CORS GET.
    twinBucket.addCorsRule({
      allowedMethods: [s3.HttpMethods.GET, s3.HttpMethods.HEAD],
      allowedOrigins: ['*'],
      allowedHeaders: ['*'],
      maxAge: 3000,
    });

    // Upload the generated pump model + TwinMaker scene document into the workspace bucket.
    const twinAssets = new s3deploy.BucketDeployment(this, 'DeployTwinAssets', {
      destinationBucket: twinBucket,
      sources: [
        s3deploy.Source.asset(path.join(__dirname, '../../twinmaker'), {
          exclude: ['*', '!pump.glb', '!scene.json'],
        }),
      ],
    });

    const scene = new twinmaker.CfnScene(this, 'PumpScene', {
      workspaceId: workspace.workspaceId,
      sceneId: 'PumpScene',
      contentLocation: `s3://${twinBucket.bucketName}/scene.json`,
    });
    scene.addDependency(workspace);
    scene.node.addDependency(twinAssets);

    // Cognito Identity Pool: hands the browser temporary READ-ONLY credentials
    // scoped to this TwinMaker workspace + its S3 bucket (no login required).
    // allowClassicFlow: the viewer uses the basic (classic) flow so the browser
    // gets full role permissions via AssumeRoleWithWebIdentity. The enhanced flow
    // (GetCredentialsForIdentity) scopes credentials with a session policy that
    // excludes iottwinmaker, which would block scene loading.
    const identityPool = new cognito.CfnIdentityPool(this, 'ViewerIdentityPool', {
      allowUnauthenticatedIdentities: true,
      allowClassicFlow: true,
    });
    const unauthRole = new iam.Role(this, 'ViewerUnauthRole', {
      assumedBy: new iam.FederatedPrincipal(
        'cognito-identity.amazonaws.com',
        {
          StringEquals: { 'cognito-identity.amazonaws.com:aud': identityPool.ref },
          'ForAnyValue:StringLike': { 'cognito-identity.amazonaws.com:amr': 'unauthenticated' },
        },
        'sts:AssumeRoleWithWebIdentity',
      ),
    });
    unauthRole.addToPolicy(new iam.PolicyStatement({
      actions: [
        'iottwinmaker:GetWorkspace', 'iottwinmaker:GetScene', 'iottwinmaker:GetEntity',
        'iottwinmaker:ListEntities', 'iottwinmaker:GetComponentType', 'iottwinmaker:ListComponentTypes',
        'iottwinmaker:GetPropertyValue', 'iottwinmaker:GetPropertyValueHistory', 'iottwinmaker:ExecuteQuery',
      ],
      resources: [workspace.attrArn, `${workspace.attrArn}/*`],
    }));
    twinBucket.grantRead(unauthRole);
    new cognito.CfnIdentityPoolRoleAttachment(this, 'ViewerRoleAttach', {
      identityPoolId: identityPool.ref,
      roles: { unauthenticated: unauthRole.roleArn },
    });

    /* ---------------- Static hosting: S3 + CloudFront ---------------- */
    const siteBucket = new s3.Bucket(this, 'DashboardBucket', {
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
      enforceSSL: true,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
    });

    const distribution = new cf.Distribution(this, 'DashboardCdn', {
      defaultRootObject: 'index.html',
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(siteBucket),
        viewerProtocolPolicy: cf.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: cf.CachePolicy.CACHING_OPTIMIZED,
      },
      comment: 'Digital Twin PdM dashboard',
    });

    // Deploy the 2D dashboard (index.html at the repo root). prune:false so it
    // does not delete the /3d viewer assets that live in the same bucket.
    new s3deploy.BucketDeployment(this, 'DeployDashboard', {
      destinationBucket: siteBucket,
      distribution,
      distributionPaths: ['/*'],
      prune: false,
      sources: [
        s3deploy.Source.asset(path.join(__dirname, '../..'), {
          exclude: ['*', '!index.html'], // ship only the dashboard file
        }),
      ],
    });

    // Deploy the bundled 3D TwinMaker SceneViewer app under /3d, plus a runtime
    // config.json carrying the (post-deploy) Cognito pool id, region, scene, etc.
    new s3deploy.BucketDeployment(this, 'DeployViewer', {
      destinationBucket: siteBucket,
      destinationKeyPrefix: '3d',
      distribution,
      distributionPaths: ['/3d/*'],
      prune: false,
      sources: [
        s3deploy.Source.asset(path.join(__dirname, '../../viewer/dist')),
        s3deploy.Source.jsonData('config.json', {
          region: Aws.REGION,
          identityPoolId: identityPool.ref,
          roleArn: unauthRole.roleArn,
          workspaceId: workspace.workspaceId,
          sceneId: scene.sceneId,
          entityId: assetName,
          componentName: 'PumpTelemetry',
          apiUrl: `${httpApi.apiEndpoint}/health`,
        }),
      ],
    });

    /* ---------------- Outputs ---------------- */
    new CfnOutput(this, 'DashboardUrl', { value: `https://${distribution.distributionDomainName}` });
    new CfnOutput(this, 'SceneViewerUrl', { value: `https://${distribution.distributionDomainName}/3d/index.html` });
    new CfnOutput(this, 'ApiUrl', { value: `${httpApi.apiEndpoint}/health` });
    new CfnOutput(this, 'TwinMakerWorkspace', { value: workspace.workspaceId });
    new CfnOutput(this, 'SceneId', { value: scene.sceneId });
    new CfnOutput(this, 'ViewerIdentityPoolId', { value: identityPool.ref });
    new CfnOutput(this, 'AssetEntityId', { value: assetName });
    new CfnOutput(this, 'Region', { value: Aws.REGION });
  }
}
